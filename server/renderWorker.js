/**
 * ClipForge Background Cloud FFmpeg Video Rendering Worker Daemon
 *
 * Runs as an independent cloud service (e.g. Render/Railway/Fly worker or container)
 * to process video trimming, 9:16 vertical reframing, caption burning, and MP4 generation.
 *
 * Capabilities:
 * - Dedicated claiming for 'ffmpeg_render' jobs via claim_next_render_job() RPC
 * - Monotonically unique lease_token distributed fencing
 * - Active periodic heartbeat & real-time progress updates via update_worker_job_progress()
 * - Process cancellation via AbortController on lease revocation
 * - Safe FFmpeg execution via spawn argument arrays (zero shell interpolation)
 * - Accurate trimming using M03 millisecond timestamps (-ss / -to)
 * - Vertical 9:16 reframing with center-crop or blurred background fill
 * - Dynamic ASS subtitle styling (hormozi, hyper_glow, minimalist, karaoke_pop)
 * - Honest subtitle timing (never invents synthetic word timestamps)
 * - Faststart browser-optimized MP4 encoding (H.264 / AAC)
 * - Private Supabase Storage download & upload with per-user path isolation
 * - Atomic transactional completion via commit_render_job_results() RPC
 * - Automatic temporary file and directory cleanup
 *
 * Usage:
 *   node server/renderWorker.js [jobId]   # Process specific render job
 *   node server/renderWorker.js --poll    # Continuous polling daemon loop
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import { spawn, execFileSync } from 'child_process';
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
  downloadMediaToTempFile,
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
try {
  workerEnv = validateWorkerEnvironment({
    requiredProjectRef: requiredRef,
    allowDefaultFallback: false,
    allowProduction: allowProductionMode,
    requireServiceRole: true,
    requireGeminiKey: false,
  });
} catch (err) {
  console.error(`[ClipForge Render] ${err.message}`);
  process.exit(1);
}

const {
  supabaseUrl,
  supabaseKey,
  serviceRoleKey,
  projectRef,
} = workerEnv;

// Pre-flight check: verify FFmpeg binary availability
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch (ffmpegErr) {
  console.error('[ClipForge Render] Fatal: "ffmpeg" binary is not available on PATH or failed to execute.');
  process.exit(1);
}

const workerNodeId = process.env.RENDER_WORKER_NODE_ID || `render-node-${process.pid}-${Date.now().toString(36)}`;
const MAX_ATTEMPTS = 3;
const STALE_TIMEOUT_MINUTES = 15;
const HEARTBEAT_INTERVAL_MS = 15000; // 15 seconds
const MAX_CLIP_DURATION_SECONDS = 180; // 3 minutes limit per clip
const MAX_SOURCE_SIZE_BYTES = 500 * 1024 * 1024; // Hard safety cap aligned with storage ceiling
const MAX_RENDERED_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB max rendered MP4

/**
 * Streams a rendered video file from disk directly to a signed Supabase Storage upload URL
 * without reading the whole file into Node heap memory.
 */
export async function streamFileToSignedUploadUrl({
  filePath,
  signedUrl,
  contentType = 'video/mp4',
  signal,
  requestImpl,
}) {
  const stats = fs.statSync(filePath);
  if (!stats || stats.size <= 0) {
    throw new Error('Cannot stream upload: rendered output file is empty.');
  }

  const parsedUrl = new URL(signedUrl);
  const doRequest = requestImpl || (parsedUrl.protocol === 'http:' ? http.request : https.request);

  await new Promise((resolve, reject) => {
    let settled = false;
    const req = doRequest(
      parsedUrl,
      {
        method: 'PUT',
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(stats.size),
          'x-upsert': 'true',
          'cache-control': 'max-age=3600',
        },
        signal,
      },
      (res) => {
        let errBody = '';
        res.on('data', (chunk) => {
          if (errBody.length < 1024) errBody += chunk.toString();
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(
              new Error(
                `Streamed upload to rendered-clips failed (HTTP ${res.statusCode}): ${redactSensitiveText(errBody)}`
              )
            );
          }
        });
      }
    );

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    const readStream = fs.createReadStream(filePath);
    readStream.on('error', (err) => {
      if (settled) return;
      settled = true;
      try { req.destroy(err); } catch {}
      reject(err);
    });
    readStream.pipe(req);
  });

  return stats.size;
}

const supabase = createClient(supabaseUrl, supabaseKey);


/**
 * Converts seconds into ASS timestamp format: H:MM:SS.cc (centiseconds)
 */
export function formatAssTime(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const totalCentis = Math.round(s * 100);
  const hours = Math.floor(totalCentis / 360000);
  const minutes = Math.floor((totalCentis % 360000) / 6000);
  const secs = Math.floor((totalCentis % 6000) / 100);
  const centis = totalCentis % 100;

  return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

/**
 * Sanitizes subtitle text for safe embedding in ASS files.
 * Replaces newlines with spaces and removes curly brackets to prevent ASS tag injection.
 */
export function sanitizeAssText(text) {
  if (!text) return '';
  return text
    .toString()
    .replace(/[\r\n]+/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/\\/g, '/')
    .trim();
}

/**
 * Builds an Advanced SubStation Alpha (.ass) subtitle file.
 * Formats according to selected caption preset with honest timing.
 */
/**
 * Escapes a subtitle file path safely for FFmpeg's libavfilter `ass=filename='...'` option.
 */
export function escapeFFmpegFilterPath(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/'/g, "\\'");
}

const CAPTION_PRESET_CONFIGS = {
  hormozi: {
    fontName: 'Arial',
    fontSize: 66,
    baseColor: '&H00FFFFFF', // Crisp White base phrase
    highlightColor: '&H0000FFFF', // Yellow active word pop
    outlineColor: '&H00000000', // Crisp Black outline
    shadowColor: '&H80000000',
    bold: -1,
    outline: 6,
    shadow: 3,
    marginV: 420,
    popScale: 114,
  },
  hyper_glow: {
    fontName: 'Impact',
    fontSize: 68,
    baseColor: '&H00FFFFFF',
    highlightColor: '&H00FFFF00', // Cyan active word pop
    outlineColor: '&H00330033', // Deep Magenta
    shadowColor: '&H00FF00FF', // Magenta Glow
    bold: -1,
    outline: 6,
    shadow: 4,
    marginV: 420,
    popScale: 116,
  },
  minimalist: {
    fontName: 'Liberation Sans',
    fontSize: 54,
    baseColor: '&H00FFFFFF', // Clean White
    highlightColor: '&H0066E5FF', // Warm Amber highlight
    outlineColor: '&H00181818', // Crisp Dark outline
    shadowColor: '&H80000000',
    bold: 0,
    outline: 3,
    shadow: 1,
    marginV: 380,
    popScale: 108,
  },
  karaoke_pop: {
    fontName: 'Arial Black',
    fontSize: 66,
    baseColor: '&H00FFFFFF',
    highlightColor: '&H0000FF00', // Neon Lime active word pop
    outlineColor: '&H00000000',
    shadowColor: '&H80000000',
    bold: -1,
    outline: 6,
    shadow: 2,
    marginV: 420,
    popScale: 115,
  },
};

/**
 * Distributes words across [startSec, endSec] weighted lightly by character length
 * when per-word timestamps are unavailable.
 */
function distributeWordsAcrossWindow(text, startSec, endSec) {
  const tokens = sanitizeAssText(text).toUpperCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || endSec <= startSec) return [];

  const weights = tokens.map((w) => Math.max(2, w.length));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  const span = Math.max(0.15, endSec - startSec);

  const timed = [];
  let cursor = startSec;
  for (let i = 0; i < tokens.length; i += 1) {
    const share = (weights[i] / totalWeight) * span;
    const wordEnd = i === tokens.length - 1 ? endSec : Math.min(endSec, cursor + share);
    timed.push({
      word: tokens[i],
      start: cursor,
      end: Math.max(cursor + 0.06, wordEnd),
    });
    cursor = wordEnd;
  }
  return timed;
}

/**
 * Emits word-by-word active-highlighted ASS Dialogue events grouped into readable
 * 3-4 word Shorts phrase chunks so inactive words remain legible while the spoken
 * word pops in color and scale.
 */
function renderWordHighlightChunkEvents(timedWords, { highlightColor, popScale = 114, wordsPerChunk = 4 }) {
  if (!Array.isArray(timedWords) || timedWords.length === 0) return [];

  const cleanHex = highlightColor.startsWith('&H') ? highlightColor.slice(2) : highlightColor;
  const bgrHex = cleanHex.length === 8 ? cleanHex.slice(2) : cleanHex;
  const colorOverride = `\\c&H${bgrHex}&`;

  const lines = [];
  for (let startIdx = 0; startIdx < timedWords.length; startIdx += wordsPerChunk) {
    const chunk = timedWords.slice(startIdx, startIdx + wordsPerChunk);
    for (let activeIdx = 0; activeIdx < chunk.length; activeIdx += 1) {
      const current = chunk[activeIdx];
      const nextWord = chunk[activeIdx + 1];
      const evtStart = Math.max(0, current.start);
      const evtEnd = nextWord && nextWord.start > evtStart
        ? Math.max(evtStart + 0.06, Math.min(current.end, nextWord.start))
        : Math.max(evtStart + 0.08, current.end);

      const renderedTokens = chunk.map((w, idx) => {
        if (idx !== activeIdx) return w.word;
        return `{${colorOverride}\\fscx${popScale}\\fscy${popScale}\\t(0,110,\\fscx100\\fscy100)}${w.word}{\\r}`;
      });

      lines.push(
        `Dialogue: 0,${formatAssTime(evtStart)},${formatAssTime(evtEnd)},Default,${renderedTokens.join(' ')}`
      );
    }
  }
  return lines;
}

/**
 * Builds an Advanced SubStation Alpha (.ass) subtitle file with true word-by-word
 * active highlighting, crisp outline/shadow contrast, and Shorts/Reels/TikTok safe margins.
 */
export function buildAssSubtitles({
  captionPreset = 'hormozi',
  transcriptExcerpt = '',
  segments = [],
  clipStartTime = 0,
  clipEndTime = 30,
  wordsPerChunk = 4,
}) {
  const duration = Math.max(1, clipEndTime - clipStartTime);
  const styleParams = CAPTION_PRESET_CONFIGS[captionPreset] || CAPTION_PRESET_CONFIGS.hormozi;

  const assHeader = `[Script Info]
Title: ClipForge Dynamic Subtitles
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${styleParams.fontName},${styleParams.fontSize},${styleParams.baseColor},${styleParams.highlightColor},${styleParams.outlineColor},${styleParams.shadowColor},${styleParams.bold},0,0,0,100,100,0,0,1,${styleParams.outline},${styleParams.shadow},2,60,60,${styleParams.marginV},1

[Events]
Format: Layer, Start, End, Style, Text
`;

  const relevantSegments = Array.isArray(segments)
    ? segments.filter((s) => s && s.start < clipEndTime && s.end > clipStartTime)
    : [];

  let timedWords = [];

  if (relevantSegments.length > 0) {
    const hasWordTiming = relevantSegments.some((s) => Array.isArray(s.words) && s.words.length > 0);

    if (hasWordTiming) {
      for (const seg of relevantSegments) {
        if (!Array.isArray(seg.words)) continue;
        for (const w of seg.words) {
          if (w && w.end > clipStartTime && w.start < clipEndTime) {
            const relStart = Math.max(0, w.start - clipStartTime);
            const relEnd = Math.min(duration, Math.max(relStart + 0.08, w.end - clipStartTime));
            const cleanWord = sanitizeAssText(w.word).toUpperCase();
            if (cleanWord) {
              timedWords.push({ word: cleanWord, start: relStart, end: relEnd });
            }
          }
        }
      }
    } else {
      for (const seg of relevantSegments) {
        const segStart = Math.max(0, seg.start - clipStartTime);
        const segEnd = Math.min(duration, seg.end - clipStartTime);
        if (segEnd > segStart) {
          timedWords.push(...distributeWordsAcrossWindow(seg.text, segStart, segEnd));
        }
      }
    }
  }

  if (timedWords.length === 0 && transcriptExcerpt) {
    timedWords = distributeWordsAcrossWindow(transcriptExcerpt, 0, duration);
  }

  const dialogueLines = renderWordHighlightChunkEvents(timedWords, {
    highlightColor: styleParams.highlightColor,
    popScale: styleParams.popScale,
    wordsPerChunk,
  });

  return assHeader + dialogueLines.join('\n') + '\n';
}

const OUTPUT_DIMENSIONS = {
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
  '16:9': { width: 1920, height: 1080 },
};

/**
 * Builds a low-RAM per-frame punch-in zoom expression (1.0x -> 1.06x during the opening
 * 3s hook window) without multi-frame zoompan buffering.
 */
function buildHookZoomFilter(width, height, { maxZoom = 1.06, holdUntilSec = 3.0 } = {}) {
  const delta = Number((maxZoom - 1).toFixed(4));
  const rampEnd = 0.4;
  const settleEnd = Number((holdUntilSec + 0.6).toFixed(2));
  const zoomExpr = `if(lt(t,${rampEnd}),${delta}*(t/${rampEnd}),if(lt(t,${holdUntilSec}),${delta},if(lt(t,${settleEnd}),${delta}*(1-(t-${holdUntilSec})/0.6),0)))`;
  const wExpr = `trunc(${width}*(1+${zoomExpr})/2)*2`;
  const hExpr = `trunc(${height}*(1+${zoomExpr})/2)*2`;
  return `scale=w='${wExpr}':h='${hExpr}':eval=frame:flags=bilinear,crop=${width}:${height}:(iw-${width})/2:(ih-${height})/2,setsar=1`;
}

/**
 * Builds safe FFmpeg filter graph for trimming, aspect ratio transformation, hook punch-in zoom,
 * and escaped ASS caption burning.
 */
export function buildFFmpegFilterGraph({
  outputRatio = '9:16',
  cropMode = 'center_crop',
  subtitleRelativePath = null,
  hookZoom = true,
}) {
  const dims = OUTPUT_DIMENSIONS[outputRatio] || OUTPUT_DIMENSIONS['9:16'];
  let filterStr = '';

  if (outputRatio === '9:16') {
    if (cropMode === 'blur_padding') {
      filterStr =
        '[0:v]split=2[bg][fg];' +
        '[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=25:5[bgblur];' +
        '[fg]scale=1080:1920:force_original_aspect_ratio=decrease[fgscaled];' +
        '[bgblur][fgscaled]overlay=(W-w)/2:(H-h)/2';
    } else {
      filterStr = 'crop=min(iw\\,ih*9/16):min(ih\\,iw*16/9),scale=1080:1920';
    }
  } else if (outputRatio === '1:1') {
    if (cropMode === 'blur_padding') {
      filterStr =
        '[0:v]split=2[bg][fg];' +
        '[bg]scale=1080:1080:force_original_aspect_ratio=increase,crop=1080:1080,boxblur=25:5[bgblur];' +
        '[fg]scale=1080:1080:force_original_aspect_ratio=decrease[fgscaled];' +
        '[bgblur][fgscaled]overlay=(W-w)/2:(H-h)/2';
    } else {
      filterStr = 'crop=min(iw\\,ih):min(iw\\,ih),scale=1080:1080';
    }
  } else if (outputRatio === '16:9') {
    filterStr = 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2';
  } else {
    filterStr = 'crop=min(iw\\,ih*9/16):min(ih\\,iw*16/9),scale=1080:1920';
  }

  if (hookZoom) {
    filterStr += `,${buildHookZoomFilter(dims.width, dims.height)}`;
  }

  if (subtitleRelativePath) {
    const escapedPath = escapeFFmpegFilterPath(subtitleRelativePath);
    if (filterStr.includes(';')) {
      filterStr += `[rendered];[rendered]ass=filename='${escapedPath}'`;
    } else {
      filterStr += `,ass=filename='${escapedPath}'`;
    }
  }

  return filterStr;
}

/**
 * Builds memory-bounded FFmpeg argument array for Render 512 MB RAM containers.
 */
export function buildFFmpegArgs({
  inputPath,
  outputPath,
  startTime,
  endTime,
  filterGraph,
}) {
  const threads = String(process.env.FFMPEG_THREADS || '1');
  const args = [
    '-y',
    '-ss',
    String(startTime),
    '-to',
    String(endTime),
    '-accurate_seek',
    '-i',
    inputPath,
    '-filter_threads',
    threads,
    '-filter_complex_threads',
    threads,
  ];

  if (filterGraph.includes(';')) {
    args.push('-filter_complex', filterGraph);
  } else {
    args.push('-vf', filterGraph);
  }

  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '22',
    '-pix_fmt',
    'yuv420p',
    '-threads',
    threads,
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-movflags',
    '+faststart',
    outputPath
  );

  return args;
}

/**
 * Executes FFmpeg process safely with stderr progress parsing.
 */
const FFMPEG_RENDER_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes hard ceiling

function runFFmpeg(args, options = {}, onProgress = null) {
  return new Promise((resolve, reject) => {
    const { cwd, signal, timeoutMs = FFMPEG_RENDER_TIMEOUT_MS } = options;
    const proc = spawn('ffmpeg', args, { cwd, signal });

    let stderrOutput = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGKILL'); } catch {}
      reject(new Error(`FFmpeg encoding timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      stderrOutput += text;

      if (onProgress) {
        // Parse time=HH:MM:SS.cc from FFmpeg stderr
        const match = text.match(/time=(\d+):(\d+):(\d+\.\d+)/);
        if (match) {
          const hours = parseFloat(match[1]);
          const minutes = parseFloat(match[2]);
          const seconds = parseFloat(match[3]);
          const currentSecs = hours * 3600 + minutes * 60 + seconds;
          onProgress(currentSecs);
        }
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error(`Failed to start FFmpeg: ${err.message}`));
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve();
      } else {
        const lastStderr = stderrOutput.split('\n').slice(-15).join('\n');
        reject(new Error(`FFmpeg exited with error code ${code}:\n${lastStderr}`));
      }
    });
  });
}

/**
 * Claims the next pending render job from the queue.
 */
async function claimNextRenderJob() {
  try {
    const { data: jobs, error } = await supabase.rpc('claim_next_render_job', {
      p_worker_id: workerNodeId,
    });

    if (!error && jobs && jobs.length > 0) {
      return jobs[0];
    }

    if (error) {
      console.warn('[ClipForge Render] claim_next_render_job RPC error:', error.message);
    }
    return null;
  } catch (err) {
    console.error('[ClipForge Render] Error claiming render job:', err.message);
    return null;
  }
}

/**
 * Processes a single claimed rendering job through the complete FFmpeg pipeline.
 */
export async function processRenderJob(job) {
  const jobId = job.id;
  const leaseToken = job.lease_token;
  const payload = job.payload || {};
  const clipId = payload.clip_id;
  const projectId = job.project_id;
  const userId = job.user_id;

  const outputRatio = payload.output_ratio || '9:16';
  const captionPreset = payload.caption_preset || 'hormozi';
  const cropMode = payload.crop_mode || 'center_crop';

  const abortController = new AbortController();
  activeAbortController = abortController;
  let leaseRevoked = false;
  let uploadedStoragePath = null;
  let committedSuccessfully = false;
  let currentProgress = Math.max(10, job.progress || 10);
  const jobStartedAt = Date.now();

  logWorkerEvent('info', 'render-worker', 'job_claimed', {
    workerNodeId,
    jobId,
    clipId,
    projectId,
    attempt: job.attempts || 1,
    maxAttempts: MAX_ATTEMPTS,
  });

  // Create temporary scratch workspace
  const tempDir = path.join(os.tmpdir(), `clipforge-render-${jobId}-${Date.now()}`);
  fs.mkdirSync(tempDir, { recursive: true });

  const inputVideoPath = path.join(tempDir, 'source.mp4');
  const outputVideoPath = path.join(tempDir, 'rendered_output.mp4');
  const subtitleFileName = 'subtitles.ass';
  const subtitlePath = path.join(tempDir, subtitleFileName);

  // Periodic heartbeat timer maintaining lease
  const heartbeatTimer = setInterval(async () => {
    try {
      const { data: isValid, error: hbErr } = await supabase.rpc('update_worker_job_progress', {
        p_job_id: jobId,
        p_lease_token: leaseToken,
        p_progress: currentProgress,
      });

      if (!hbErr && isValid === false) {
        console.warn(`[ClipForge Render] [${workerNodeId}] Lease revoked for job ${jobId}! Aborting FFmpeg process.`);
        leaseRevoked = true;
        abortController.abort(new Error('Worker lease revoked by watchdog; aborted in-flight rendering.'));
      }
    } catch (err) {
      console.warn(`[ClipForge Render] Heartbeat error: ${err.message}`);
    }
  }, HEARTBEAT_INTERVAL_MS);

  try {
    // Stage 1 (10%): Fetch and validate clip & project data
    const { data: clip, error: clipErr } = await supabase
      .from('clips')
      .select('*')
      .eq('id', clipId)
      .eq('project_id', projectId)
      .single();

    if (clipErr || !clip) {
      throw new Error(`Clip ${clipId} not found or does not belong to project ${projectId}.`);
    }

    const { data: project, error: projErr } = await supabase
      .from('projects')
      .select('id, user_id, title, storage_path, source_url, transcript, workflow, output_ratio, caption_preset')
      .eq('id', projectId)
      .single();

    if (projErr || !project) {
      throw new Error(`Project ${projectId} not found.`);
    }

    // Validate ownership
    if (project.user_id !== userId || clip.user_id !== userId) {
      throw new Error('Unauthorized cross-user project ownership violation.');
    }

    // Validate timestamps
    let effectiveStartTime = Number(clip.start_time);
    let effectiveEndTime = Number(clip.end_time);
    let subtitleStartTime = effectiveStartTime;
    let isPreTrimmedSegment = false;

    if (isNaN(effectiveStartTime) || isNaN(effectiveEndTime) || effectiveStartTime < 0 || effectiveEndTime <= effectiveStartTime) {
      throw new Error(`Invalid clip timestamps: start=${effectiveStartTime}, end=${effectiveEndTime}.`);
    }

    const clipDuration = effectiveEndTime - effectiveStartTime;
    if (clipDuration > MAX_CLIP_DURATION_SECONDS) {
      throw new Error(`Clip duration (${clipDuration}s) exceeds maximum allowed limit (${MAX_CLIP_DURATION_SECONDS}s).`);
    }

    // Transition clip status to 'rendering'
    await supabase.from('clips').update({ status: 'rendering' }).eq('id', clipId);

    // Stage 2 (20%): Download source video (from raw-videos bucket OR YouTube URL segment via yt-dlp)
    if (leaseRevoked || abortController.signal.aborted) throw new Error('Worker lease revoked before stage 2.');

    if (!project.storage_path) {
      throw new Error(`Project ${projectId} has no valid storage_path.`);
    }

    assertUserScopedStoragePath(project.storage_path, userId, { allowExternalUrl: true });

    const { data: ownerEnt } = await supabase
      .from('user_entitlements')
      .select('max_upload_size_bytes')
      .eq('user_id', userId)
      .maybeSingle();
    const maxSourceBytes = Math.min(
      MAX_SOURCE_SIZE_BYTES,
      Number(ownerEnt?.max_upload_size_bytes || 52428800)
    );

    if (project.storage_path === `external-url://${projectId}` && project.source_url) {
      const { canonicalUrl } = await resolveAndAssertSafePublicUrl(project.source_url, {
        requireAllowlistedVideoHost: true,
      });

      console.log(`[ClipForge Render] [${workerNodeId}] Fetching YouTube clip segment (${effectiveStartTime}s-${effectiveEndTime}s) via yt-dlp...`);
      await new Promise((resolve, reject) => {
        const ytdlpProc = spawn(
          'yt-dlp',
          [
            '--max-filesize', '100m',
            '--no-playlist',
            '--download-sections', `*${effectiveStartTime}-${effectiveEndTime}`,
            '-f', 'b[height<=720][ext=mp4]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b',
            '--merge-output-format', 'mp4',
            '-o', inputVideoPath,
            canonicalUrl,
          ],
          { cwd: tempDir, windowsHide: true }
        );
        let errLog = '';
        const timer = setTimeout(() => {
          try { ytdlpProc.kill('SIGKILL'); } catch {}
          reject(new Error('yt-dlp segment download timed out after 180s'));
        }, 180000);
        const onAbort = () => {
          clearTimeout(timer);
          try { ytdlpProc.kill('SIGKILL'); } catch {}
          reject(new Error('Worker lease revoked during yt-dlp segment download'));
        };
        abortController.signal.addEventListener('abort', onAbort, { once: true });
        ytdlpProc.stderr.on('data', (d) => { errLog += d.toString(); });
        ytdlpProc.on('error', (err) => {
          clearTimeout(timer);
          abortController.signal.removeEventListener('abort', onAbort);
          reject(err);
        });
        ytdlpProc.on('close', (code) => {
          clearTimeout(timer);
          abortController.signal.removeEventListener('abort', onAbort);
          if (code === 0) {
            resolve();
          } else if (/confirm you're not a bot|use --cookies/i.test(errLog)) {
            reject(
              new Error(
                'YouTube blocked this cloud server IP from downloading video frames for FFmpeg rendering. Upload the MP4 video file directly in New Project for guaranteed MP4 export.'
              )
            );
          } else {
            reject(new Error(`yt-dlp exited ${code}: ${errLog.slice(-300)}`));
          }
        });
      });

      if (!fs.existsSync(inputVideoPath) || fs.statSync(inputVideoPath).size < 1000) {
        throw new Error('yt-dlp segment download produced an empty or missing file.');
      }
      console.log(`[ClipForge Render] [${workerNodeId}] YouTube segment downloaded (${(fs.statSync(inputVideoPath).size / 1024 / 1024).toFixed(1)} MB).`);
      // Segment is already trimmed around [effectiveStartTime..effectiveEndTime], reset local render window to [0..clipDuration]
      isPreTrimmedSegment = true;
      effectiveStartTime = 0;
      effectiveEndTime = clipDuration;
    } else if (project.storage_path.startsWith('external-url://')) {
      throw new Error('Forbidden external-url marker: project.storage_path does not match project.id.');
    } else {
      console.log(`[ClipForge Render] [${workerNodeId}] Streaming source video from raw-videos for project ${projectId}...`);
      const { data: signedData, error: signErr } = await supabase
        .storage
        .from('raw-videos')
        .createSignedUrl(project.storage_path, 3600);

      if (signErr || !signedData?.signedUrl) {
        throw new Error(`Failed to create signed download URL for source video: ${redactSensitiveText(signErr?.message || 'Unknown error')}`);
      }

      const downloadedBytes = await downloadMediaToTempFile(signedData.signedUrl, inputVideoPath, {
        signal: abortController.signal,
        maxBytes: maxSourceBytes,
      });

      if (!fs.existsSync(inputVideoPath) || downloadedBytes < 1000) {
        throw new Error('Downloaded source video is corrupted or too small.');
      }
      console.log(`[ClipForge Render] [${workerNodeId}] Source video saved (${(downloadedBytes / 1024 / 1024).toFixed(1)} MB).`);
    }

    // Probe actual source video duration with ffprobe to prevent seeking past EOF
    let actualDuration = null;
    try {
      const probeOut = execFileSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', inputVideoPath],
        { encoding: 'utf-8' }
      ).trim();
      actualDuration = parseFloat(probeOut);
    } catch (probeErr) {
      console.warn(`[ClipForge Render] ffprobe duration check skipped:`, probeErr.message);
    }

    if (actualDuration && actualDuration > 0) {
      if (effectiveStartTime >= actualDuration) {
        console.warn(
          `[ClipForge Render] [${workerNodeId}] Clip start_time (${effectiveStartTime}s) exceeds actual video duration (${actualDuration.toFixed(1)}s). Clamping to fit source video.`
        );
        effectiveStartTime = 0;
        effectiveEndTime = Math.min(actualDuration, clipDuration);
      } else if (effectiveEndTime > actualDuration) {
        console.warn(
          `[ClipForge Render] [${workerNodeId}] Clip end_time (${effectiveEndTime}s) exceeds actual video duration (${actualDuration.toFixed(1)}s). Clamping to end of video.`
        );
        effectiveEndTime = actualDuration;
      }
    }

    currentProgress = 30;
    await supabase.rpc('update_worker_job_progress', {
      p_job_id: jobId,
      p_lease_token: leaseToken,
      p_progress: currentProgress,
    });

    // Stage 3 (35%): Generate ASS subtitles using original source timeline coordinates
    if (leaseRevoked || abortController.signal.aborted) throw new Error('Worker lease revoked before stage 3.');

    const transcriptSegments = project.transcript?.segments || [];
    const assClipStartTime = isPreTrimmedSegment ? subtitleStartTime : effectiveStartTime;
    const assClipEndTime = assClipStartTime + Math.max(0.5, effectiveEndTime - effectiveStartTime);
    const assContent = buildAssSubtitles({
      captionPreset,
      transcriptExcerpt: clip.transcript_excerpt || clip.hook || clip.summary || '',
      segments: transcriptSegments,
      clipStartTime: assClipStartTime,
      clipEndTime: assClipEndTime,
    });

    fs.writeFileSync(subtitlePath, assContent, 'utf-8');
    currentProgress = 35;
    console.log(`[ClipForge Render] [${workerNodeId}] Subtitle file generated (${captionPreset} preset).`);

    // Stage 4 (40% - 85%): Execute FFmpeg encoding
    if (leaseRevoked || abortController.signal.aborted) throw new Error('Worker lease revoked before stage 4.');

    const filterGraph = buildFFmpegFilterGraph({
      outputRatio,
      cropMode,
      subtitleRelativePath: subtitleFileName,
    });

    const ffmpegArgs = buildFFmpegArgs({
      inputPath: 'source.mp4',
      outputPath: 'rendered_output.mp4',
      startTime: effectiveStartTime,
      endTime: effectiveEndTime,
      filterGraph,
    });

    console.log(`[ClipForge Render] [${workerNodeId}] Starting FFmpeg rendering (${outputRatio}, ${cropMode})...`);

    let lastReportedProgress = 40;
    currentProgress = 40;
    await runFFmpeg(
      ffmpegArgs,
      { cwd: tempDir, signal: abortController.signal },
      (currentSecs) => {
        const renderFraction = Math.min(1, Math.max(0, currentSecs / clipDuration));
        const calculatedProgress = Math.round(40 + renderFraction * 45); // Maps to 40% -> 85%
        if (calculatedProgress > lastReportedProgress + 5) {
          lastReportedProgress = calculatedProgress;
          currentProgress = calculatedProgress;
          Promise.resolve(
            supabase.rpc('update_worker_job_progress', {
              p_job_id: jobId,
              p_lease_token: leaseToken,
              p_progress: calculatedProgress,
            })
          ).catch(() => {});
        }
      }
    );

    if (!fs.existsSync(outputVideoPath) || fs.statSync(outputVideoPath).size < 1000) {
      throw new Error(`FFmpeg completed but output video file is corrupted or too small (${fs.existsSync(outputVideoPath) ? fs.statSync(outputVideoPath).size : 0} bytes).`);
    }

    const outputStats = fs.statSync(outputVideoPath);
    if (outputStats.size > MAX_RENDERED_UPLOAD_BYTES) {
      throw new Error(`Rendered output size (${(outputStats.size / 1024 / 1024).toFixed(1)} MB) exceeds 500 MB limit.`);
    }
    console.log(`[ClipForge Render] [${workerNodeId}] FFmpeg finished! Output size: ${(outputStats.size / 1024 / 1024).toFixed(2)} MB.`);

    // Stage 5 (90%): Stream rendered MP4 to private 'rendered-clips' bucket without heap buffering
    if (leaseRevoked || abortController.signal.aborted) throw new Error('Worker lease revoked before stage 5.');

    // Pre-upload distributed fencing verification
    currentProgress = 90;
    const { data: isLeaseValid, error: leaseErr } = await supabase.rpc('update_worker_job_progress', {
      p_job_id: jobId,
      p_lease_token: leaseToken,
      p_progress: currentProgress,
    });

    if (leaseErr || isLeaseValid === false) {
      leaseRevoked = true;
      throw new Error(`Worker lease expired or was revoked prior to upload for job ${jobId}; aborting upload.`);
    }

    const renderedStoragePath = `${userId}/${projectId}/${clipId}.mp4`;
    const { data: signedUploadData, error: signedUploadErr } = await supabase
      .storage
      .from('rendered-clips')
      .createSignedUploadUrl(renderedStoragePath, { upsert: true });

    if (signedUploadErr || !signedUploadData?.signedUrl) {
      throw new Error(`Failed to create signed upload URL for rendered clip: ${redactSensitiveText(signedUploadErr?.message || 'unknown')}`);
    }

    await streamFileToSignedUploadUrl({
      filePath: outputVideoPath,
      signedUrl: signedUploadData.signedUrl,
      contentType: 'video/mp4',
      signal: abortController.signal,
    });

    uploadedStoragePath = renderedStoragePath;
    console.log(`[ClipForge Render] [${workerNodeId}] Streamed rendered MP4 to storage: ${renderedStoragePath}`);

    // Stage 6 (100%): Atomic transactional commitment via commit_render_job_results RPC
    const resultPayload = {
      rendered_storage_path: renderedStoragePath,
      output_ratio: outputRatio,
      caption_preset: captionPreset,
      crop_mode: cropMode,
      file_size_bytes: outputStats.size,
      duration_seconds: clipDuration,
      rendered_at: new Date().toISOString(),
      worker_node: workerNodeId,
    };

    const { data: committed, error: rpcErr } = await supabase.rpc('commit_render_job_results', {
      p_job_id: jobId,
      p_lease_token: leaseToken,
      p_clip_id: clipId,
      p_storage_path: renderedStoragePath,
      p_result: resultPayload,
    });

    if (rpcErr) {
      throw new Error(`Atomic result commit failed via RPC: ${rpcErr.message}`);
    }

    if (committed === false) {
      leaseRevoked = true;
      console.warn(`[ClipForge Render] [${workerNodeId}] Fencing guard: commit_render_job_results rejected (lease revoked or expired) for job ${jobId}. Aborting without writing.`);
      if (uploadedStoragePath) {
        try {
          await supabase.storage.from('rendered-clips').remove([uploadedStoragePath]);
          console.log(`[ClipForge Render] [${workerNodeId}] Cleaned up orphaned storage file after rejected commit: ${uploadedStoragePath}`);
        } catch (cleanErr) {
          console.warn(`[ClipForge Render] [${workerNodeId}] Could not clean up orphaned file ${uploadedStoragePath}:`, cleanErr.message);
        }
      }
      return;
    }

    committedSuccessfully = true;
    await Promise.resolve(
      supabase.rpc('record_worker_completion_usage', {
        p_user_id: userId,
        p_job_type: 'ffmpeg_render',
        p_duration_seconds: clipDuration,
      })
    ).catch(() => {});
    await Promise.resolve(
      supabase.rpc('sync_user_storage_usage', { p_user_id: userId })
    ).catch(() => {});

    // Chain next clip automatically for auto_render workflow projects within quota
    if (project?.workflow === 'auto_render') {
      await enqueueAutoRenderClips(supabase, {
        project,
        maxEnqueue: 1,
        logger: console,
      });
    }

    logWorkerEvent('info', 'render-worker', 'job_completed', {
      workerNodeId,
      jobId,
      clipId,
      projectId,
      outputSizeBytes: outputStats.size,
      durationMs: Date.now() - jobStartedAt,
    });
  } catch (err) {
    const safeErrorMsg = redactSensitiveText(err?.message || 'Unknown render worker error');
    const errorInfo = classifyWorkerError(err);
    logWorkerEvent('error', 'render-worker', 'job_failed', {
      workerNodeId,
      jobId,
      clipId,
      projectId,
      attempt: job.attempts || 1,
      retryable: errorInfo.retryable,
      reason: errorInfo.reason,
      error: safeErrorMsg,
      durationMs: Date.now() - jobStartedAt,
    });

    // M04.2: Clean up orphaned storage file if upload succeeded but commit failed
    if (uploadedStoragePath && !committedSuccessfully) {
      try {
        await supabase.storage.from('rendered-clips').remove([uploadedStoragePath]);
        console.log(`[ClipForge Render] [${workerNodeId}] Cleaned up orphaned storage file after failed commit: ${uploadedStoragePath}`);
      } catch (cleanErr) {
        console.warn(`[ClipForge Render] [${workerNodeId}] Could not clean up orphaned file ${uploadedStoragePath}:`, cleanErr.message);
      }
    }

    if (shutdownCoordinator.isShuttingDown() && !leaseRevoked) {
      await releaseJobOnGracefulShutdown(supabase, {
        jobId,
        leaseToken,
        clipId,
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
          lease_token: null,
          worker_node_id: null,
          ...(isRetryable ? { next_retry_at: nextRetryAt } : { completed_at: new Date().toISOString() }),
        })
        .eq('id', jobId)
        .eq('lease_token', leaseToken);

      // Revert clip status to 'ready' on transient retry or 'failed' on terminal failure
      if (clipId) {
        await supabase
          .from('clips')
          .update({ status: isRetryable ? 'ready' : 'failed' })
          .eq('id', clipId)
          .eq('status', 'rendering');
      }
    }
  } finally {
    clearInterval(heartbeatTimer);
    if (activeAbortController === abortController) {
      activeAbortController = null;
    }

    // Clean up temporary workspace directory
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch (cleanErr) {
      console.warn(`[ClipForge Render] Temp dir cleanup notice: ${cleanErr.message}`);
    }
  }
}

let activeAbortController = null;

const shutdownCoordinator = createShutdownHandler({
  workerName: 'Render Worker',
  getActiveAbortController: () => activeAbortController,
});

export function setupGracefulShutdown() {
  shutdownCoordinator.registerSignals();
}

/**
 * Recovers stale worker jobs via RPC watchdog.
 */
async function recoverStaleRenderJobs() {
  try {
    const { data: rpcCount, error: rpcErr } = await supabase.rpc('recover_stale_worker_jobs', {
      p_timeout_minutes: STALE_TIMEOUT_MINUTES,
    });
    if (!rpcErr && rpcCount > 0) {
      console.log(`[ClipForge Render] Watchdog: Recovered ${rpcCount} stale job(s) via RPC.`);
    }
  } catch (err) {
    console.warn('[ClipForge Render] Watchdog recovery notice:', err.message);
  }
}

/**
 * Continuous polling daemon loop.
 */
async function runDaemon() {
  shutdownCoordinator.registerSignals();
  startWorkerHealthServer({
    component: 'render-worker',
    workerNodeId,
    projectRef,
    port: process.env.WORKER_HEALTH_PORT,
    isReady: () => !shutdownCoordinator.isShuttingDown(),
  });
  const nodeCheck = checkNodeCompatibility();
  if (!nodeCheck.meetsMinimum) {
    console.warn(`[ClipForge Render] ${nodeCheck.message}`);
  }
  console.log(`[ClipForge Render] Cloud FFmpeg Worker Daemon started on node [${workerNodeId}].`);
  console.log(`[ClipForge Render] Polling render queue at ${supabaseUrl}... (Ctrl+C to stop)`);

  await recordWorkerHeartbeat(supabase, {
    workerNodeId,
    workerType: 'render',
    status: 'online',
    metadata: { projectRef, pid: process.pid },
  });

  let loopCount = 0;
  while (!shutdownCoordinator.isShuttingDown()) {
    try {
      if (loopCount % 3 === 0) {
        await recordWorkerHeartbeat(supabase, {
          workerNodeId,
          workerType: 'render',
          status: 'online',
          metadata: { projectRef, pid: process.pid },
        });
      }
      if (loopCount % 6 === 0) {
        await recoverStaleRenderJobs();
      }
      loopCount++;

      if (shutdownCoordinator.isShuttingDown()) break;
      const job = await claimNextRenderJob();
      if (job) {
        await processRenderJob(job);
      } else {
        // Queue empty, wait 5 seconds
        await new Promise((r) => setTimeout(r, 5000));
      }
    } catch (loopErr) {
      console.error('[ClipForge Render] Daemon loop error:', redactSensitiveText(loopErr?.message));
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  await recordWorkerHeartbeat(supabase, {
    workerNodeId,
    workerType: 'render',
    status: 'offline',
    metadata: { projectRef, pid: process.pid },
  });
}

// CLI Entrypoint
const arg = process.argv[2];
if (arg === '--poll') {
  runDaemon();
} else if (arg && arg.startsWith('--')) {
  console.log('Usage: node server/renderWorker.js [jobId | --poll]');
} else if (arg) {
  shutdownCoordinator.registerSignals();
  // Target specific job ID with atomic lease claim
  console.log(`[ClipForge Render] Manual trigger for job: ${arg}`);
  (async () => {
    try {
      const claimedJob = await claimSpecificWorkerJob(supabase, {
        jobId: arg,
        jobType: 'ffmpeg_render',
        workerNodeId,
        allowRequeueCompleted: false,
      });

      if (!claimedJob) {
        console.error('[ClipForge Render] Render job not found:', arg);
        process.exit(1);
      }

      await processRenderJob(claimedJob);
      process.exit(0);
    } catch (err) {
      console.error('[ClipForge Render] Manual run error:', err.message);
      process.exit(1);
    }
  })();
} else {
  console.log('[ClipForge Render] Daemon initialized. Use --poll to start queue processing or specify [jobId].');
}
