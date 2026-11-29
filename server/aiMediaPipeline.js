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
export function runProcessCapture(cmd, args, { timeoutMs = 45000, signal, includeStderr = false } = {}) {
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
        resolve(includeStderr ? { stdout, stderr } : stdout);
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

/**
 * Formats seconds as MM:SS (or HH:MM:SS for >= 1h) for structured AI prompt transcripts.
 */
export function formatTimestampMMSS(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Parses HH:MM:SS(.mmm) or MM:SS(.mmm) timestamp string into seconds.
 */
export function parseTimestampToSeconds(raw) {
  if (!raw) return null;
  const normalized = String(raw).trim().replace(',', '.');
  const match = normalized.match(/^(?:(\d{1,3}):)?([0-5]?\d):([0-5]\d(?:\.\d+)?)$/);
  if (!match) return null;
  const hrs = match[1] ? Number(match[1]) : 0;
  const mins = Number(match[2]);
  const secs = Number(match[3]);
  const total = hrs * 3600 + mins * 60 + secs;
  return Number.isFinite(total) ? Math.round(total * 1000) / 1000 : null;
}

function stripSubtitleMarkup(text) {
  return String(text || '')
    .replace(/<\d{1,2}:\d{2}:\d{2}[.,]\d{3}>/g, '')
    .replace(/<\/?[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function deduplicateRollingCueText(prevText, nextText) {
  if (!nextText) return '';
  if (!prevText) return nextText;
  const prevLower = prevText.toLowerCase();
  const nextLower = nextText.toLowerCase();
  if (nextLower === prevLower || prevLower.endsWith(nextLower)) return '';
  if (nextLower.startsWith(prevLower)) {
    return nextText.slice(prevText.length).trim();
  }

  // Check multi-word suffix/prefix overlap typical of YouTube auto-captions
  const prevWords = prevText.split(/\s+/);
  const nextWords = nextText.split(/\s+/);
  const maxCheck = Math.min(prevWords.length, nextWords.length);
  for (let overlap = maxCheck; overlap >= 2; overlap -= 1) {
    const tail = prevWords.slice(prevWords.length - overlap).join(' ').toLowerCase();
    const head = nextWords.slice(0, overlap).join(' ').toLowerCase();
    if (tail === head) {
      return nextWords.slice(overlap).join(' ').trim();
    }
  }
  return nextText;
}

/**
 * Merges raw subtitle cues into sentence-level segments while deduplicating rolling
 * auto-caption lines and preserving word-level timestamps when available.
 */
export function mergeSubtitleCuesIntoSentences(
  cues,
  { maxPauseSeconds = 1.2, maxSentenceSeconds = 14, maxChars = 220 } = {}
) {
  if (!Array.isArray(cues) || cues.length === 0) return [];

  const sorted = cues
    .filter((c) => c && Number.isFinite(Number(c.start)) && Number.isFinite(Number(c.end)) && Number(c.end) > Number(c.start))
    .map((c) => ({
      start: Math.round(Number(c.start) * 1000) / 1000,
      end: Math.round(Number(c.end) * 1000) / 1000,
      text: stripSubtitleMarkup(c.text),
      words: Array.isArray(c.words) ? c.words : null,
    }))
    .filter((c) => c.text.length > 0 && !/^\[(?:music|applause|laughter)\]$/i.test(c.text))
    .sort((a, b) => a.start - b.start);

  const deduped = [];
  let lastRawText = '';
  for (const cue of sorted) {
    const trimmedDelta = deduplicateRollingCueText(lastRawText, cue.text);
    lastRawText = cue.text;
    if (!trimmedDelta) continue;
    deduped.push({
      start: cue.start,
      end: cue.end,
      text: trimmedDelta,
      words: cue.words,
    });
  }

  const sentences = [];
  let buf = null;

  const flushBuf = () => {
    if (!buf || !buf.text.trim()) return;
    const cleanedWords = buf.words.length > 0
      ? buf.words.map((w) => ({
          word: w.word,
          start: Math.round(w.start * 1000) / 1000,
          end: Math.round(Math.max(w.start + 0.08, w.end) * 1000) / 1000,
        }))
      : undefined;

    sentences.push({
      start: Math.round(buf.start * 1000) / 1000,
      end: Math.round(buf.end * 1000) / 1000,
      formattedStart: formatTimestampMMSS(buf.start),
      text: buf.text.replace(/\s+/g, ' ').trim(),
      ...(cleanedWords ? { words: cleanedWords } : {}),
    });
    buf = null;
  };

  for (const cue of deduped) {
    if (!buf) {
      buf = {
        start: cue.start,
        end: cue.end,
        text: cue.text,
        words: cue.words ? [...cue.words] : [],
      };
    } else {
      const pause = cue.start - buf.end;
      const candidateDuration = cue.end - buf.start;
      const candidateLen = buf.text.length + 1 + cue.text.length;
      const endsWithPunctuation = /[.!?…]["')\]]*$/.test(buf.text.trim());

      if (
        endsWithPunctuation ||
        pause >= maxPauseSeconds ||
        candidateDuration > maxSentenceSeconds ||
        candidateLen > maxChars
      ) {
        flushBuf();
        buf = {
          start: cue.start,
          end: cue.end,
          text: cue.text,
          words: cue.words ? [...cue.words] : [],
        };
      } else {
        buf.text = `${buf.text} ${cue.text}`;
        buf.end = Math.max(buf.end, cue.end);
        if (cue.words) {
          buf.words.push(...cue.words);
        }
      }
    }

    if (buf && /[.!?…]["')\]]*$/.test(buf.text.trim())) {
      flushBuf();
    }
  }
  flushBuf();

  return sentences;
}

function extractInlineVttWords(rawBlock, cueStart, cueEnd) {
  const tokenRegex = /<(\d{1,2}:\d{2}:\d{2}[.,]\d{3})>/g;
  if (!tokenRegex.test(rawBlock)) return null;

  const parts = rawBlock.split(/<(\d{1,2}:\d{2}:\d{2}[.,]\d{3})>/);
  const words = [];
  let cursorTime = cueStart;

  for (let i = 0; i < parts.length; i += 2) {
    const chunkText = stripSubtitleMarkup(parts[i]);
    const nextTimestamp = parts[i + 1] ? parseTimestampToSeconds(parts[i + 1]) : null;
    if (chunkText) {
      const tokens = chunkText.split(/\s+/).filter(Boolean);
      const spanEnd = nextTimestamp && nextTimestamp > cursorTime ? nextTimestamp : cueEnd;
      const step = Math.max(0.08, (spanEnd - cursorTime) / Math.max(1, tokens.length));
      for (let t = 0; t < tokens.length; t += 1) {
        const ws = cursorTime + t * step;
        const we = Math.min(cueEnd, ws + step);
        words.push({ word: tokens[t], start: ws, end: Math.max(ws + 0.08, we) });
      }
    }
    if (nextTimestamp !== null) {
      cursorTime = nextTimestamp;
    }
  }

  return words.length > 0 ? words : null;
}

/**
 * Parses WebVTT subtitles (including YouTube inline karaoke timestamps and rolling captions)
 * into clean [MM:SS] sentence segments.
 */
export function parseVttToSentenceSegments(vttText) {
  if (!vttText || typeof vttText !== 'string') return [];

  const lines = vttText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const cues = [];
  const timeRangeRegex = /^((?:\d{1,2}:)?[0-5]?\d:[0-5]\d[.,]\d{3})\s+-->\s+((?:\d{1,2}:)?[0-5]?\d:[0-5]\d[.,]\d{3})(?:\s+.*)?$/;

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed === 'WEBVTT' || trimmed.startsWith('Kind:') || trimmed.startsWith('Language:')) {
      i += 1;
      continue;
    }
    if (trimmed === 'STYLE' || trimmed === 'NOTE' || trimmed.startsWith('NOTE ')) {
      while (i < lines.length && lines[i].trim() !== '') i += 1;
      continue;
    }

    const timeMatch = trimmed.match(timeRangeRegex);
    if (!timeMatch) {
      i += 1;
      continue;
    }

    const cueStart = parseTimestampToSeconds(timeMatch[1]);
    const cueEnd = parseTimestampToSeconds(timeMatch[2]);
    i += 1;

    const rawLines = [];
    while (i < lines.length && lines[i].trim() !== '') {
      rawLines.push(lines[i]);
      i += 1;
    }

    if (cueStart !== null && cueEnd !== null && cueEnd > cueStart && rawLines.length > 0) {
      const joinedRaw = rawLines.join(' ');
      const cleaned = stripSubtitleMarkup(joinedRaw);
      if (cleaned) {
        const inlineWords = extractInlineVttWords(joinedRaw, cueStart, cueEnd);
        cues.push({
          start: cueStart,
          end: cueEnd,
          text: cleaned,
          ...(inlineWords ? { words: inlineWords } : {}),
        });
      }
    }
  }

  return mergeSubtitleCuesIntoSentences(cues);
}

/**
 * Parses YouTube json3 timed-text payload into sentence segments with word timings.
 */
export function parseJson3Subtitles(json3Input) {
  let payload = json3Input;
  if (typeof json3Input === 'string') {
    try {
      payload = JSON.parse(json3Input);
    } catch {
      return [];
    }
  }
  const events = Array.isArray(payload?.events) ? payload.events : [];
  if (events.length === 0) return [];

  const cues = [];
  for (const ev of events) {
    if (!ev || !Array.isArray(ev.segs) || !Number.isFinite(Number(ev.tStartMs))) continue;
    const baseMs = Number(ev.tStartMs);
    const durMs = Math.max(300, Number(ev.dDurationMs) || 1500);
    const cueStart = baseMs / 1000;
    const cueEnd = (baseMs + durMs) / 1000;

    const rawSegs = [];
    for (const seg of ev.segs) {
      const token = stripSubtitleMarkup(seg?.utf8 || '');
      if (!token) continue;
      const offsetMs = Number(seg?.tOffsetMs);
      const segStart = Number.isFinite(offsetMs) ? (baseMs + offsetMs) / 1000 : cueStart;
      rawSegs.push({ token, start: segStart });
    }
    if (rawSegs.length === 0) continue;

    const words = [];
    for (let idx = 0; idx < rawSegs.length; idx += 1) {
      const s = rawSegs[idx];
      const nextStart = rawSegs[idx + 1]?.start ?? cueEnd;
      const subTokens = s.token.split(/\s+/).filter(Boolean);
      const segSpan = Math.max(0.08 * subTokens.length, nextStart - s.start);
      const step = segSpan / Math.max(1, subTokens.length);
      for (let k = 0; k < subTokens.length; k += 1) {
        const ws = s.start + k * step;
        const we = Math.min(cueEnd, ws + step);
        words.push({ word: subTokens[k], start: ws, end: Math.max(ws + 0.08, we) });
      }
    }

    const joined = words.map((w) => w.word).join(' ').trim();
    if (joined) {
      cues.push({ start: cueStart, end: cueEnd, text: joined, words });
    }
  }

  return mergeSubtitleCuesIntoSentences(cues);
}

/**
 * Extracts explicit MM:SS / HH:MM:SS timestamps from top viewer comments and clusters them
 * into fixed-width (default 15s) engagement hotspot buckets.
 */
export function clusterCommentHotspots(
  comments,
  { maxComments = 100, bucketSeconds = 15, videoDuration = null } = {}
) {
  if (!Array.isArray(comments) || comments.length === 0) return [];

  const capped = comments.slice(0, Math.max(1, maxComments));
  const hasDuration = Number.isFinite(Number(videoDuration)) && Number(videoDuration) > 0;
  const tsRegex = /(?:^|[\s(\[@])(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)(?=$|[\s)\],.!?;:])/g;
  const buckets = new Map();

  for (const item of capped) {
    const rawText = typeof item === 'string' ? item : item?.text || item?.content || '';
    const text = String(rawText).trim();
    if (!text) continue;

    const likes = Math.max(0, Number(typeof item === 'object' ? item?.like_count ?? item?.likeCount ?? 0 : 0) || 0);
    const weight = 1 + Math.min(8, Math.log1p(likes));
    const seenBucketsForComment = new Set();

    tsRegex.lastIndex = 0;
    let match;
    while ((match = tsRegex.exec(text)) !== null) {
      const hrs = match[1] ? Number(match[1]) : 0;
      const mins = Number(match[2]);
      const secs = Number(match[3]);
      const timestampSeconds = hrs * 3600 + mins * 60 + secs;
      if (hasDuration && timestampSeconds >= Number(videoDuration)) continue;

      const bucketStart = Math.floor(timestampSeconds / bucketSeconds) * bucketSeconds;
      if (seenBucketsForComment.has(bucketStart)) continue;
      seenBucketsForComment.add(bucketStart);

      const bucketEnd = bucketStart + bucketSeconds;
      let entry = buckets.get(bucketStart);
      if (!entry) {
        entry = {
          bucketStart,
          bucketEnd,
          formattedRange: `${formatTimestampMMSS(bucketStart)} - ${formatTimestampMMSS(bucketEnd)}`,
          mentionCount: 0,
          weightedScore: 0,
          sampleQuotes: [],
        };
        buckets.set(bucketStart, entry);
      }
      entry.mentionCount += 1;
      entry.weightedScore = Math.round((entry.weightedScore + weight) * 100) / 100;
      if (entry.sampleQuotes.length < 3) {
        const snippet = text.replace(/\s+/g, ' ').slice(0, 140);
        if (!entry.sampleQuotes.includes(snippet)) {
          entry.sampleQuotes.push(snippet);
        }
      }
    }
  }

  return Array.from(buckets.values()).sort(
    (a, b) => b.mentionCount - a.mentionCount || b.weightedScore - a.weightedScore || a.bucketStart - b.bucketStart
  );
}

/**
 * Parses yt-dlp live_chat NDJSON entries into normalized { offsetSeconds, text } messages.
 */
export function parseLiveChatReplayJson(rawNdjson) {
  if (!rawNdjson || typeof rawNdjson !== 'string') return [];
  const messages = [];
  const lines = rawNdjson.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      const replay = obj?.replayChatItemAction || obj;
      const offsetMs = Number(
        replay?.videoOffsetTimeMsec ?? obj?.videoOffsetTimeMsec ?? obj?.offsetMs
      );
      if (!Number.isFinite(offsetMs) || offsetMs < 0) continue;

      let text = typeof obj?.text === 'string' ? obj.text : '';
      if (!text && Array.isArray(replay?.actions)) {
        for (const act of replay.actions) {
          const runs =
            act?.addChatItemAction?.item?.liveChatTextMessageRenderer?.message?.runs ||
            act?.addChatItemAction?.item?.liveChatPaidMessageRenderer?.message?.runs;
          if (Array.isArray(runs)) {
            text = runs.map((r) => r?.text || '').join('').trim();
            if (text) break;
          }
        }
      }

      messages.push({
        offsetSeconds: offsetMs / 1000,
        text: text || '[chat]',
      });
    } catch {
      // Skip malformed line
    }
  }
  return messages;
}

/**
 * Detects live chat velocity spikes where 10-second window volume exceeds 2.5x the rolling baseline.
 */
export function detectLiveChatSpikes(
  chatMessages,
  {
    windowSeconds = 10,
    rollingWindows = 6,
    spikeMultiplier = 2.5,
    minMessagesInWindow = 3,
    videoDuration = null,
  } = {}
) {
  if (!Array.isArray(chatMessages) || chatMessages.length === 0) return [];

  const hasDuration = Number.isFinite(Number(videoDuration)) && Number(videoDuration) > 0;
  const bins = new Map();
  let maxBin = 0;

  for (const msg of chatMessages) {
    if (!msg) continue;
    let offsetSec = null;
    if (Number.isFinite(Number(msg.offsetSeconds))) {
      offsetSec = Number(msg.offsetSeconds);
    } else if (Number.isFinite(Number(msg.timestampSeconds))) {
      offsetSec = Number(msg.timestampSeconds);
    } else if (Number.isFinite(Number(msg.offsetMs))) {
      offsetSec = Number(msg.offsetMs) / 1000;
    } else if (Number.isFinite(Number(msg.videoOffsetTimeMsec))) {
      offsetSec = Number(msg.videoOffsetTimeMsec) / 1000;
    }
    if (offsetSec === null || offsetSec < 0) continue;
    if (hasDuration && offsetSec >= Number(videoDuration)) continue;

    const binIdx = Math.floor(offsetSec / windowSeconds);
    if (binIdx > maxBin) maxBin = binIdx;
    let bucket = bins.get(binIdx);
    if (!bucket) {
      bucket = { count: 0, samples: [] };
      bins.set(binIdx, bucket);
    }
    bucket.count += 1;
    const msgText = String(msg.text || msg.message || '').replace(/\s+/g, ' ').trim();
    if (msgText && bucket.samples.length < 3 && !bucket.samples.includes(msgText)) {
      bucket.samples.push(msgText.slice(0, 100));
    }
  }

  if (bins.size === 0) return [];

  const rawSpikes = [];
  for (const [binIdx, bucket] of Array.from(bins.entries()).sort((a, b) => a[0] - b[0])) {
    if (bucket.count < minMessagesInWindow) continue;

    let neighborSum = 0;
    let neighborCount = 0;
    let maxNeighbor = 0;
    const lo = Math.max(0, binIdx - rollingWindows);
    const hi = Math.min(maxBin, binIdx + rollingWindows);
    for (let j = lo; j <= hi; j += 1) {
      if (j === binIdx) continue;
      const val = bins.get(j)?.count || 0;
      neighborCount += 1;
      neighborSum += val;
      if (val > maxNeighbor) maxNeighbor = val;
    }

    // Use a single-peak-trimmed rolling average when >= 3 neighbor windows exist so
    // an adjacent bursting window does not inflate the baseline of a 15-20s spike.
    const trimmedSum = neighborCount >= 3 ? neighborSum - maxNeighbor : neighborSum;
    const trimmedCount = neighborCount >= 3 ? neighborCount - 1 : neighborCount;
    const rollingAvg = trimmedCount > 0 ? trimmedSum / trimmedCount : 0;
    const effectiveBaseline = rollingAvg > 0 ? rollingAvg : 1;
    const spikeRatio = bucket.count / effectiveBaseline;

    if (spikeRatio > spikeMultiplier) {
      const start = binIdx * windowSeconds;
      const end = start + windowSeconds;
      rawSpikes.push({
        start,
        end,
        count: bucket.count,
        baselineAvg: Math.round(effectiveBaseline * 100) / 100,
        spikeRatio: Math.round(spikeRatio * 100) / 100,
        samples: bucket.samples,
      });
    }
  }

  // Coalesce adjacent 10s spike windows into contiguous hotspot spans
  const merged = [];
  for (const s of rawSpikes) {
    const prev = merged[merged.length - 1];
    if (prev && s.start <= prev.end) {
      prev.end = s.end;
      prev.peakCount = Math.max(prev.peakCount, s.count);
      prev.spikeRatio = Math.max(prev.spikeRatio, s.spikeRatio);
      prev.formattedRange = `${formatTimestampMMSS(prev.start)} - ${formatTimestampMMSS(prev.end)}`;
      for (const sample of s.samples) {
        if (prev.samples.length < 3 && !prev.samples.includes(sample)) {
          prev.samples.push(sample);
        }
      }
    } else {
      merged.push({
        start: s.start,
        end: s.end,
        formattedRange: `${formatTimestampMMSS(s.start)} - ${formatTimestampMMSS(s.end)}`,
        peakCount: s.count,
        baselineAvg: s.baselineAvg,
        spikeRatio: s.spikeRatio,
        samples: [...s.samples],
      });
    }
  }

  return merged.sort((a, b) => b.spikeRatio - a.spikeRatio || b.peakCount - a.peakCount);
}

/**
 * Formats Transcript + Audience Engagement Hotspots blocks for Gemini's multimodal prompt.
 */
export function formatMultiSignalPromptContext({
  segments = [],
  commentHotspots = [],
  chatSpikes = [],
  maxTranscriptChars = 10000,
} = {}) {
  const sections = [];

  if (Array.isArray(segments) && segments.length > 0) {
    const lines = [];
    let totalChars = 0;
    for (const seg of segments) {
      const line = `[${seg.formattedStart || formatTimestampMMSS(seg.start)}] ${String(seg.text || '').trim()}`;
      if (!line.trim()) continue;
      if (totalChars + line.length > maxTranscriptChars) {
        lines.push('... (transcript truncated for context budget)');
        break;
      }
      lines.push(line);
      totalChars += line.length + 1;
    }
    if (lines.length > 0) {
      sections.push(`Transcript:\n${lines.join('\n')}`);
    }
  }

  const hotspotLines = [];
  for (const h of (commentHotspots || []).slice(0, 8)) {
    const quoteHint = h.sampleQuotes?.length ? ` | samples: "${h.sampleQuotes[0]}"` : '';
    hotspotLines.push(
      `- [${h.formattedRange}] Comment Timestamp Cluster (${h.mentionCount} viewer mentions, score ${h.weightedScore})${quoteHint}`
    );
  }
  for (const s of (chatSpikes || []).slice(0, 8)) {
    const chatHint = s.samples?.length ? ` | chat: "${s.samples[0]}"` : '';
    hotspotLines.push(
      `- [${s.formattedRange}] Live Chat Velocity Spike (${s.spikeRatio}x rolling avg, ${s.peakCount} msgs/10s)${chatHint}`
    );
  }

  if (hotspotLines.length > 0) {
    sections.push(`Audience Engagement Hotspots:\n${hotspotLines.join('\n')}`);
  }

  return sections.join('\n\n');
}

function snapSingleBoundary(targetTime, segments, { edge = 'start', maxSnapSeconds = 3.0 } = {}) {
  if (!Array.isArray(segments) || segments.length === 0 || !Number.isFinite(targetTime)) {
    return targetTime;
  }

  // 1. Check if targetTime sits strictly inside a spoken sentence
  const containingIdx = segments.findIndex(
    (s) => Number.isFinite(s?.start) && Number.isFinite(s?.end) && targetTime > s.start && targetTime < s.end
  );
  if (containingIdx >= 0) {
    const seg = segments[containingIdx];
    const nextSeg = segments[containingIdx + 1];
    const prevSeg = segments[containingIdx - 1];

    if (edge === 'start') {
      const distBack = targetTime - seg.start;
      const distNext = nextSeg ? nextSeg.start - targetTime : Infinity;
      if (distBack <= maxSnapSeconds && (distBack <= distNext || distNext > maxSnapSeconds)) {
        return seg.start;
      }
      if (distNext <= maxSnapSeconds) {
        return nextSeg.start;
      }
      if (Array.isArray(seg.words) && seg.words.length > 0) {
        const nearestWord = seg.words.reduce((best, w) =>
          Math.abs(w.start - targetTime) < Math.abs(best.start - targetTime) ? w : best
        );
        if (Math.abs(nearestWord.start - targetTime) <= maxSnapSeconds) {
          return nearestWord.start;
        }
      }
    } else {
      const distForward = seg.end - targetTime;
      const distPrev = prevSeg ? targetTime - prevSeg.end : targetTime - seg.start;
      if (distForward <= maxSnapSeconds && (distForward <= distPrev || distPrev > maxSnapSeconds)) {
        return seg.end;
      }
      if (distPrev <= maxSnapSeconds) {
        return prevSeg ? prevSeg.end : seg.start;
      }
      if (Array.isArray(seg.words) && seg.words.length > 0) {
        const nearestWord = seg.words.reduce((best, w) =>
          Math.abs(w.end - targetTime) < Math.abs(best.end - targetTime) ? w : best
        );
        if (Math.abs(nearestWord.end - targetTime) <= maxSnapSeconds) {
          return nearestWord.end;
        }
      }
    }
  }

  // 2. Snap to closest boundary endpoint (seg.start for start edge, seg.end for end edge)
  let bestVal = targetTime;
  let bestDist = maxSnapSeconds;
  for (const seg of segments) {
    const candidate = edge === 'start' ? seg.start : seg.end;
    const dist = Math.abs(candidate - targetTime);
    if (dist <= bestDist) {
      bestDist = dist;
      bestVal = candidate;
    }
  }
  return bestVal;
}

/**
 * Snaps clip start_time and end_time cleanly to spoken sentence boundaries (or word
 * boundaries on long run-on sentences) so rendered Shorts never cut mid-sentence or mid-word.
 */
export function snapClipsToSentenceBoundaries(
  clips,
  segments,
  { maxSnapSeconds = 3.0, minClipDuration = 10, videoDuration = null } = {}
) {
  if (!Array.isArray(clips) || clips.length === 0) return [];
  if (!Array.isArray(segments) || segments.length === 0) return clips;

  const sortedSegments = [...segments]
    .filter((s) => s && Number.isFinite(Number(s.start)) && Number.isFinite(Number(s.end)) && Number(s.end) > Number(s.start))
    .map((s) => ({ ...s, start: Number(s.start), end: Number(s.end) }))
    .sort((a, b) => a.start - b.start);

  if (sortedSegments.length === 0) return clips;

  const hasDuration = Number.isFinite(Number(videoDuration)) && Number(videoDuration) > 0;
  const maxDur = hasDuration ? Number(videoDuration) : Infinity;
  const sortedClips = [...clips].sort((a, b) => a.start_time - b.start_time);

  const snappedClips = [];
  for (let idx = 0; idx < sortedClips.length; idx += 1) {
    const clip = sortedClips[idx];
    const prevClip = snappedClips[snappedClips.length - 1];
    const minAllowedStart = prevClip ? prevClip.end_time : 0;

    let newStart = snapSingleBoundary(clip.start_time, sortedSegments, {
      edge: 'start',
      maxSnapSeconds,
    });
    let newEnd = snapSingleBoundary(clip.end_time, sortedSegments, {
      edge: 'end',
      maxSnapSeconds,
    });

    newStart = Math.max(minAllowedStart, Math.max(0, newStart));
    newEnd = Math.min(maxDur, newEnd);

    // Protect minimum clip duration: fall back to original boundaries if snapping collapsed duration
    if (newEnd - newStart < minClipDuration) {
      newStart = Math.max(minAllowedStart, clip.start_time);
      newEnd = Math.min(maxDur, clip.end_time);
    }

    const finalStart = Math.round(newStart * 1000) / 1000;
    const finalEnd = Math.round(newEnd * 1000) / 1000;
    if (finalEnd <= finalStart) continue;

    snappedClips.push({
      ...clip,
      start_time: finalStart,
      end_time: finalEnd,
      duration_seconds: Math.round((finalEnd - finalStart) * 1000) / 1000,
    });
  }

  return snappedClips;
}

/**
 * Extracts coarse speech-activity sentence segments using FFmpeg silencedetect
 * (ultra-low RAM null sink) as an acoustic fallback for uploaded videos without subtitles.
 */
export async function extractAcousticSpeechSegmentsFFmpeg(
  filePath,
  { runCmd = runProcessCapture, signal, durationSeconds = null, silenceNoiseDb = '-35dB', minSilenceDuration = 0.35 } = {}
) {
  if (!filePath) return [];
  try {
    const res = await runCmd(
      'ffmpeg',
      [
        '-v', 'info',
        '-i', filePath,
        '-vn',
        '-af', `silencedetect=noise=${silenceNoiseDb}:d=${minSilenceDuration}`,
        '-f', 'null',
        '-',
      ],
      { timeoutMs: 45000, signal, includeStderr: true }
    );
    const stderr = typeof res === 'string' ? res : String(res?.stderr || '');
    const pauses = [];
    let currentStart = null;
    for (const line of stderr.split(/\r?\n/)) {
      const mStart = line.match(/silence_start:\s*([0-9.]+)/);
      if (mStart) currentStart = Number(mStart[1]);
      const mEnd = line.match(/silence_end:\s*([0-9.]+)/);
      if (mEnd) {
        const endVal = Number(mEnd[1]);
        pauses.push({ start: currentStart ?? Math.max(0, endVal - minSilenceDuration), end: endVal });
        currentStart = null;
      }
    }

    const totalDur = Number.isFinite(Number(durationSeconds)) && Number(durationSeconds) > 0
      ? Number(durationSeconds)
      : (pauses[pauses.length - 1]?.end || 0);
    if (totalDur <= 0) return [];

    const segments = [];
    let cursor = 0;
    for (const p of pauses) {
      if (p.start > cursor + 0.25) {
        segments.push({
          start: Math.round(cursor * 1000) / 1000,
          end: Math.round(p.start * 1000) / 1000,
          text: '',
        });
      }
      cursor = Math.max(cursor, p.end);
    }
    if (totalDur > cursor + 0.25) {
      segments.push({
        start: Math.round(cursor * 1000) / 1000,
        end: Math.round(totalDur * 1000) / 1000,
        text: '',
      });
    }
    return segments;
  } catch {
    return [];
  }
}

/**
 * Opportunistically extracts YouTube metadata, subtitles (json3/vtt -> sentence segments),
 * top viewer comments (capped), and live chat replay spikes via yt-dlp without downloading video.
 * Never throws on datacenter IP gating; cleanly cleans temporary scratch files in finally.
 */
export async function fetchYouTubeMultiSignals(
  canonicalUrl,
  { tempDir = os.tmpdir(), runCmd = runProcessCapture, signal, maxComments = 100 } = {}
) {
  const signalDir = fs.mkdtempSync(path.join(tempDir, 'clipforge_yt_'));
  const outputTemplate = path.join(signalDir, '%(id)s.%(ext)s');
  const result = {
    ok: false,
    title: null,
    durationSeconds: null,
    videoId: null,
    segments: [],
    commentHotspots: [],
    chatSpikes: [],
    commentsSampled: 0,
    liveChatSampled: 0,
    error: null,
  };

  try {
    const metaRaw = await runCmd(
      'yt-dlp',
      [
        '--skip-download',
        '--no-playlist',
        '--dump-single-json',
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs', 'en.*,en,live_chat',
        '--sub-format', 'json3/vtt/best',
        '--write-comments',
        '--extractor-args', `youtube:max_comments=${maxComments}`,
        '-o', outputTemplate,
        canonicalUrl,
      ],
      { timeoutMs: 25000, signal }
    );

    const meta = JSON.parse(String(metaRaw || '{}'));
    result.ok = true;
    result.title = meta?.title || null;
    result.videoId = meta?.id || null;
    result.durationSeconds = Number(meta?.duration) > 0 ? Math.round(Number(meta.duration)) : null;

    if (Array.isArray(meta?.comments) && meta.comments.length > 0) {
      const capped = meta.comments.slice(0, maxComments);
      result.commentsSampled = capped.length;
      result.commentHotspots = clusterCommentHotspots(capped, {
        maxComments,
        videoDuration: result.durationSeconds,
      });
    }

    const files = fs.readdirSync(signalDir);
    const json3File = files.find((f) => f.endsWith('.json3'));
    const vttFile = files.find((f) => f.endsWith('.vtt'));
    const liveChatFile = files.find((f) => f.includes('live_chat') && f.endsWith('.json'));

    if (json3File) {
      result.segments = parseJson3Subtitles(fs.readFileSync(path.join(signalDir, json3File), 'utf-8'));
    } else if (vttFile) {
      result.segments = parseVttToSentenceSegments(fs.readFileSync(path.join(signalDir, vttFile), 'utf-8'));
    }

    if (liveChatFile) {
      const chatMsgs = parseLiveChatReplayJson(fs.readFileSync(path.join(signalDir, liveChatFile), 'utf-8'));
      result.liveChatSampled = chatMsgs.length;
      result.chatSpikes = detectLiveChatSpikes(chatMsgs, {
        videoDuration: result.durationSeconds,
      });
    }

    return result;
  } catch (err) {
    result.error = err?.message || 'yt-dlp metadata/subtitles blocked or unavailable';
    return result;
  } finally {
    try {
      fs.rmSync(signalDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}
