/**
 * ClipForge AI Media Preparation & Gemini Files API Pipeline
 *
 * Pure, testable helpers for:
 * - Downloading uploaded videos from Supabase signed URLs safely
 * - Probing real media duration & streams via ffprobe
 * - Selecting direct video vs compressed audio vs low-res visual proxy
 * - Uploading media to Gemini Files API via resumable upload & polling for ACTIVE
 * - Validating & deduplicating discovered clips without overlaps or out-of-bounds timestamps
 * - Safely cleaning up temporary local files and Gemini Files API resources
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { spawn } from 'child_process';
import { safeFetchWithValidatedRedirects } from './workerEnv.js';

export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_UPLOAD_URL = 'https://generativelanguage.googleapis.com/upload/v1beta/files';

export const DIRECT_VIDEO_MAX_BYTES = 45 * 1024 * 1024; // 45 MB direct multimodal upload ceiling
export const MAX_SOURCE_DOWNLOAD_BYTES = 500 * 1024 * 1024; // 500 MB download safety cap
export const MAX_AUDIO_ANALYSIS_SECONDS = 1800; // 30 min @ 48kbps mono (~10.8 MB)
export const MAX_VIDEO_DURATION_SECONDS = 3600; // 1 hour server-side duration ceiling

/**
 * Verifies actual file header magic bytes to reject spoofed/corrupt executables or non-media files.
 */
export function verifyMediaFileSignature(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    if (bytesRead < 4) {
      throw new Error('Uploaded file is too small or empty to contain a valid media header.');
    }

    // ISO Base Media (MP4 / M4V / MOV / M4A): bytes 4..7 == "ftyp"
    if (bytesRead >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'mp4_mov';
    // EBML (WebM / MKV): 1A 45 DF A3
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm_mkv';
    // RIFF AVI / WAV: "RIFF" + "AVI " / "WAVE"
    if (bytesRead >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
      const sub = buf.subarray(8, 12).toString('ascii');
      if (sub === 'AVI ' || sub === 'WAVE') return 'riff_media';
    }
    // MP3 / ID3 / OGG / FLAC audio
    if (
      buf.subarray(0, 3).toString('ascii') === 'ID3' ||
      (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) ||
      buf.subarray(0, 4).toString('ascii') === 'OggS' ||
      buf.subarray(0, 4).toString('ascii') === 'fLaC'
    ) {
      return 'audio_container';
    }

    throw new Error('Unsupported or spoofed file signature: file header does not match a valid video/audio container.');
  } finally {
    fs.closeSync(fd);
  }
}

const EXTENSION_MIME_MAP = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
};

/**
 * Infers a Gemini-compatible MIME type from a file path or storage key.
 */
export function inferMediaMimeType(filePath, fallback = 'video/mp4') {
  const ext = path.extname(String(filePath || '')).toLowerCase().split('?')[0];
  return EXTENSION_MIME_MAP[ext] || fallback;
}

/**
 * Spawns a local CLI tool (ffmpeg, ffprobe, yt-dlp) without shell interpolation.
 */
export function runProcessCapture(cmd, args, { timeoutMs = 45000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }

    const proc = spawn(cmd, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGKILL'); } catch {}
      cleanup();
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGKILL'); } catch {}
      cleanup();
      reject(new Error('Aborted'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    proc.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-300)}`));
      }
    });
  });
}

/**
 * Probes local media metadata using ffprobe.
 * Returns { durationSeconds: number | null, hasVideo: boolean, hasAudio: boolean }.
 */
export async function probeMediaInfo(filePath, { runCmd = runProcessCapture, signal } = {}) {
  const raw = await runCmd(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=codec_type',
      '-of', 'json',
      filePath,
    ],
    { timeoutMs: 25000, signal }
  );

  const parsed = JSON.parse(raw || '{}');
  const durationNum = Number(parsed?.format?.duration);
  const durationSeconds = Number.isFinite(durationNum) && durationNum > 0
    ? Math.round(durationNum)
    : null;
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const hasVideo = streams.some((s) => s?.codec_type === 'video');
  const hasAudio = streams.some((s) => s?.codec_type === 'audio');

  return { durationSeconds, hasVideo, hasAudio };
}

/**
 * Downloads a remote media URL (such as a Supabase signed URL) to a temp file
 * with bounded size enforcement and AbortSignal support. Never logs the URL.
 */
export async function downloadMediaToTempFile(
  url,
  targetPath,
  { fetchImpl = fetch, lookupImpl, signal, maxBytes = MAX_SOURCE_DOWNLOAD_BYTES } = {}
) {
  const res = fetchImpl === fetch
    ? await safeFetchWithValidatedRedirects(url, { fetchImpl, lookupImpl, signal })
    : await fetchImpl(url, { signal });
  if (!res.ok) {
    throw new Error(`Failed to download source media (HTTP ${res.status}).`);
  }

  const contentLengthHeader = res.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const expectedBytes = Number(contentLengthHeader);
    if (Number.isFinite(expectedBytes) && expectedBytes > maxBytes) {
      throw new Error(`Source media exceeds ${Math.round(maxBytes / (1024 * 1024))} MB worker limit.`);
    }
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  if (res.body && typeof res.body.getReader === 'function') {
    let downloadedBytes = 0;
    const nodeStream = Readable.fromWeb(res.body);
    nodeStream.on('data', (chunk) => {
      downloadedBytes += chunk.length;
      if (downloadedBytes > maxBytes) {
        nodeStream.destroy(new Error(`Source media download exceeded ${Math.round(maxBytes / (1024 * 1024))} MB limit.`));
      }
    });
    const outStream = fs.createWriteStream(targetPath);
    try {
      await pipeline(nodeStream, outStream);
      return downloadedBytes;
    } catch (pipeErr) {
      cleanupLocalFiles([targetPath]);
      throw pipeErr;
    }
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    cleanupLocalFiles([targetPath]);
    throw new Error(`Source media exceeds ${Math.round(maxBytes / (1024 * 1024))} MB worker limit.`);
  }
  fs.writeFileSync(targetPath, buf);
  return buf.length;
}

/**
 * Decides the best Gemini media preparation strategy for an uploaded media file.
 */
export function selectGeminiMediaStrategy({ filePath, sizeBytes, hasAudio, hasVideo }) {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new Error('Uploaded file is empty.');
  }
  if (!hasAudio && !hasVideo) {
    throw new Error('Uploaded file does not contain a readable video or audio stream.');
  }

  const mimeType = inferMediaMimeType(filePath, '');
  const isDirectAudio = mimeType.startsWith('audio/');

  if (isDirectAudio && hasAudio && sizeBytes <= DIRECT_VIDEO_MAX_BYTES) {
    return {
      strategy: 'direct_audio',
      mimeType,
      mode: 'uploaded_audio',
    };
  }

  if (hasVideo && sizeBytes <= DIRECT_VIDEO_MAX_BYTES && mimeType.startsWith('video/')) {
    return {
      strategy: 'direct_video',
      mimeType,
      mode: 'uploaded_video',
    };
  }

  if (hasAudio) {
    return {
      strategy: 'extract_audio',
      mimeType: 'audio/mpeg',
      mode: 'uploaded_audio',
    };
  }

  return {
    strategy: 'transcode_video_proxy',
    mimeType: 'video/mp4',
    mode: 'uploaded_video_proxy',
  };
}

/**
 * Prepares an uploaded raw-videos file for Gemini Files API ingestion.
 * Returns { uploadPath, mimeType, mode, durationSeconds, tempFilesToUnlink }.
 */
export async function prepareUploadedMediaForGemini({
  signedUrl,
  storagePath,
  projectId,
  tempDir = os.tmpdir(),
  maxBytes = MAX_SOURCE_DOWNLOAD_BYTES,
  fetchImpl = fetch,
  runCmd = runProcessCapture,
  signal,
}) {
  const ext = path.extname(String(storagePath || '')) || '.mp4';
  const stamp = `${projectId}_${Date.now()}`;
  const rawTempPath = path.join(tempDir, `clipforge_src_${stamp}${ext}`);
  const tempFilesToUnlink = [rawTempPath];

  const downloadedBytes = await downloadMediaToTempFile(signedUrl, rawTempPath, {
    fetchImpl,
    maxBytes,
    signal,
  });

  if (!fs.existsSync(rawTempPath) || downloadedBytes <= 0) {
    throw new Error('Downloaded source media is empty.');
  }

  verifyMediaFileSignature(rawTempPath);
  const probe = await probeMediaInfo(rawTempPath, { runCmd, signal });
  if (probe.durationSeconds !== null && probe.durationSeconds < 3) {
    throw new Error(`Uploaded media duration (${probe.durationSeconds}s) is too short (< 3s) for clip discovery.`);
  }
  if (probe.durationSeconds !== null && probe.durationSeconds > MAX_VIDEO_DURATION_SECONDS) {
    throw new Error(`Uploaded media duration (${probe.durationSeconds}s) exceeds maximum allowed limit (${MAX_VIDEO_DURATION_SECONDS}s).`);
  }
  const plan = selectGeminiMediaStrategy({
    filePath: rawTempPath,
    sizeBytes: downloadedBytes,
    hasAudio: probe.hasAudio,
    hasVideo: probe.hasVideo,
  });

  if (plan.strategy === 'direct_video' || plan.strategy === 'direct_audio') {
    return {
      uploadPath: rawTempPath,
      mimeType: plan.mimeType,
      mode: plan.mode,
      durationSeconds: probe.durationSeconds,
      sizeBytes: downloadedBytes,
      tempFilesToUnlink,
    };
  }

  if (plan.strategy === 'extract_audio') {
    const audioPath = path.join(tempDir, `clipforge_audio_${stamp}.mp3`);
    tempFilesToUnlink.push(audioPath);

    const args = ['-y', '-i', rawTempPath];
    if (probe.durationSeconds && probe.durationSeconds > MAX_AUDIO_ANALYSIS_SECONDS) {
      args.push('-t', String(MAX_AUDIO_ANALYSIS_SECONDS));
    }
    args.push('-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', '-f', 'mp3', audioPath);

    await runCmd('ffmpeg', args, { timeoutMs: 180000, signal });
    const stat = fs.statSync(audioPath);
    if (!stat || stat.size <= 0) {
      throw new Error('FFmpeg audio extraction produced an empty file.');
    }

    return {
      uploadPath: audioPath,
      mimeType: 'audio/mpeg',
      mode: plan.mode,
      durationSeconds: probe.durationSeconds,
      sizeBytes: stat.size,
      tempFilesToUnlink,
    };
  }

  // Fallback for large silent videos: low-bitrate visual proxy so Gemini sees visual action
  const proxyPath = path.join(tempDir, `clipforge_proxy_${stamp}.mp4`);
  tempFilesToUnlink.push(proxyPath);
  await runCmd(
    'ffmpeg',
    [
      '-y',
      '-i', rawTempPath,
      '-an',
      '-vf', "scale='min(640,iw)':-2",
      '-r', '1',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-b:v', '250k',
      '-movflags', '+faststart',
      proxyPath,
    ],
    { timeoutMs: 240000, signal }
  );

  const stat = fs.statSync(proxyPath);
  if (!stat || stat.size <= 0) {
    throw new Error('FFmpeg proxy transcode produced an empty file.');
  }

  return {
    uploadPath: proxyPath,
    mimeType: 'video/mp4',
    mode: plan.mode,
    durationSeconds: probe.durationSeconds,
    sizeBytes: stat.size,
    tempFilesToUnlink,
  };
}

/**
 * Uploads a local file to Gemini Files API using the resumable protocol and polls
 * until its state reaches ACTIVE.
 */
export async function uploadFileToGeminiFilesApi({
  filePath,
  mimeType,
  displayName,
  geminiApiKey,
  fetchImpl = fetch,
  signal,
  onFileCreated,
  pollIntervalMs = 2000,
  maxPollAttempts = 45,
}) {
  if (!geminiApiKey) {
    throw new Error('Missing Gemini API key for Files API upload.');
  }

  const fileBuf = fs.readFileSync(filePath);
  if (!fileBuf || fileBuf.length === 0) {
    throw new Error('Cannot upload an empty media file to Gemini Files API.');
  }

  const startRes = await fetchImpl(GEMINI_UPLOAD_URL, {
    method: 'POST',
    headers: {
      'x-goog-api-key': geminiApiKey,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(fileBuf.length),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: displayName || path.basename(filePath) } }),
    signal,
  });

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => '');
    throw new Error(`Gemini Files API upload initiation failed (HTTP ${startRes.status}): ${errText.slice(0, 250)}`);
  }

  const uploadUrl = startRes.headers?.get?.('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('Gemini Files API did not return an upload URL.');
  }

  const upRes = await fetchImpl(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(fileBuf.length),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: fileBuf,
    signal,
  });

  if (!upRes.ok) {
    const errText = await upRes.text().catch(() => '');
    throw new Error(`Gemini Files API media transfer failed (HTTP ${upRes.status}): ${errText.slice(0, 250)}`);
  }

  const upJson = await upRes.json();
  let fileInfo = upJson?.file || upJson;
  if (!fileInfo?.name) {
    throw new Error('Gemini Files API upload response did not include a file resource name.');
  }

  if (typeof onFileCreated === 'function') {
    onFileCreated(fileInfo.name);
  }

  let attempts = 0;
  while (fileInfo.state === 'PROCESSING') {
    if (signal?.aborted) {
      throw new Error('Aborted while waiting for Gemini media processing.');
    }
    if (attempts >= maxPollAttempts) {
      throw new Error(`Gemini file processing timed out for ${fileInfo.name}.`);
    }
    attempts += 1;
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    const checkRes = await fetchImpl(`${GEMINI_API_BASE_URL}/${fileInfo.name}`, {
      headers: { 'x-goog-api-key': geminiApiKey },
      signal,
    });
    if (!checkRes.ok) {
      throw new Error(`Gemini file status check failed (HTTP ${checkRes.status}).`);
    }
    const checkJson = await checkRes.json();
    fileInfo = checkJson?.file || checkJson;
  }

  if (fileInfo.state !== 'ACTIVE' || !fileInfo.uri) {
    throw new Error(`Gemini media file entered unexpected state "${fileInfo.state || 'unknown'}".`);
  }

  return {
    name: fileInfo.name,
    uri: fileInfo.uri,
    mimeType: fileInfo.mimeType || mimeType,
    sizeBytes: fileBuf.length,
  };
}

/**
 * Deletes a remote Gemini Files API asset cleanly.
 */
export async function deleteGeminiFile(fileName, geminiApiKey, { fetchImpl = fetch } = {}) {
  if (!fileName || !geminiApiKey) return false;
  const res = await fetchImpl(`${GEMINI_API_BASE_URL}/${fileName}`, {
    method: 'DELETE',
    headers: { 'x-goog-api-key': geminiApiKey },
  });
  return Boolean(res?.ok);
}

/**
 * Removes temporary local files without throwing.
 */
export function cleanupLocalFiles(paths = []) {
  for (const p of paths) {
    if (!p) continue;
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
      }
    } catch {
      // ignore local temp cleanup error
    }
  }
}

/**
 * Validates, clamps, and deduplicates raw LLM clip candidates against the real video duration
 * with zero overlap tolerance.
 */
export function validateAndCleanClips(rawClips, videoDuration) {
  if (!Array.isArray(rawClips)) return [];

  const hasValidDuration = Number.isFinite(videoDuration) && videoDuration > 0;
  const validated = [];

  for (const c of rawClips) {
    if (!c || typeof c !== 'object') continue;

    const start = typeof c.start_time === 'number' ? c.start_time : parseFloat(c.start_time || '0');
    const end = typeof c.end_time === 'number' ? c.end_time : parseFloat(c.end_time || '0');

    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    if (hasValidDuration && start >= videoDuration) continue;

    const boundedEnd = hasValidDuration ? Math.min(videoDuration, end) : end;
    const duration = boundedEnd - start;
    const minDuration = hasValidDuration && videoDuration < 12
      ? Math.max(3, Math.floor(videoDuration * 0.5))
      : 10;

    if (duration < minDuration) continue;

    const title = (c.title || 'Viral Moment').toString().trim().slice(0, 100);
    const hook = (c.hook || c.summary || title).toString().trim();
    const reason = (c.reason || c.hook_reason || 'High engagement potential').toString().trim();
    const category = (c.category || 'insight').toString().trim().toLowerCase();
    const transcriptExcerpt = (c.transcript_excerpt || hook).toString().trim();
    const viralityScore = Math.min(100, Math.max(0, Math.round(Number(c.virality_score) || 75)));

    const precisionStart = Math.round(start * 1000) / 1000;
    const precisionEnd = Math.round(boundedEnd * 1000) / 1000;
    const precisionDuration = Math.round((precisionEnd - precisionStart) * 1000) / 1000;

    validated.push({
      start_time: precisionStart,
      end_time: precisionEnd,
      duration_seconds: precisionDuration,
      title,
      hook,
      reason,
      category,
      transcript_excerpt: transcriptExcerpt,
      virality_score: viralityScore,
    });
  }

  // Keep highest-virality non-overlapping clips
  validated.sort((a, b) => b.virality_score - a.virality_score);
  const selected = [];
  for (const clip of validated) {
    const overlaps = selected.some(
      (s) => Math.max(clip.start_time, s.start_time) < Math.min(clip.end_time, s.end_time)
    );
    if (!overlaps) {
      selected.push(clip);
    }
  }

  return selected.sort((a, b) => a.start_time - b.start_time);
}

/**
 * Classifies worker exceptions as retryable (transient rate limit, 503, network timeout)
 * vs non-retryable permanent errors (security guard, corrupt/empty media, invalid args).
 */
export function classifyWorkerError(err) {
  const msg = String(err?.message || err || '');
  const permanentPatterns = [
    /\[Security Guard\]/i,
    /not found/i,
    /unauthorized/i,
    /forbidden/i,
    /unsupported media host/i,
    /SSRF protection/i,
    /YouTube media download failed/i,
    /YouTube video could not be accessed by Gemini/i,
    /YouTube blocked this cloud server IP/i,
    /confirm you're not a bot/i,
    /use --cookies/i,
    /spoofed file signature/i,
    /does not contain a readable video or audio stream/i,
    /Uploaded file is empty/i,
    /too short/i,
    /exceeds .* limit/i,
    /corrupted or too small/i,
    /Invalid clip timestamps/i,
    /HTTP 400\b/i,
    /HTTP 401\b/i,
    /HTTP 403\b/i,
    /HTTP 404\b/i,
    /API_KEY_INVALID/i,
  ];

  for (const pat of permanentPatterns) {
    if (pat.test(msg)) {
      return { retryable: false, reason: 'permanent_validation_or_media_error' };
    }
  }

  return { retryable: true, reason: 'transient_or_upstream_error' };
}
