// Explicit allowlist and SSRF validation for external video URLs and storage paths

export const ALLOWED_EXTERNAL_VIDEO_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

const YOUTUBE_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

export function assertAllowedExternalVideoUrl(rawUrl: string | null | undefined): string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Missing external video URL.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Malformed external video URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS video URLs are permitted.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('URLs containing embedded credentials are forbidden.');
  }

  if (parsed.port) {
    throw new Error('Non-standard URL ports are forbidden.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_EXTERNAL_VIDEO_HOSTS.has(host)) {
    throw new Error(`Unsupported video host "${host}". Only YouTube URLs or direct MP4 uploads are supported.`);
  }

  if (host === 'youtu.be') {
    const seg = parsed.pathname.replace(/^\/+/, '').split('/')[0];
    if (!YOUTUBE_ID_REGEX.test(seg)) {
      throw new Error('Invalid youtu.be video ID.');
    }
    return `https://www.youtube.com/watch?v=${seg}`;
  }

  const path = parsed.pathname;
  if (path === '/watch') {
    const v = parsed.searchParams.get('v') || '';
    if (!YOUTUBE_ID_REGEX.test(v)) {
      throw new Error('Invalid YouTube watch video ID.');
    }
    return `https://www.youtube.com/watch?v=${v}`;
  }

  const shortOrEmbed = path.match(/^\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})(?:\/)?$/);
  if (shortOrEmbed) {
    return `https://www.youtube.com/watch?v=${shortOrEmbed[1]}`;
  }

  throw new Error('Unsupported YouTube URL path format.');
}

export function isUserOwnedUploadedPath(storagePath: string | null | undefined, userId: string): boolean {
  if (!storagePath || typeof storagePath !== 'string') return false;
  const trimmed = storagePath.trim();
  if (/[\r\n\0?#\\]/.test(trimmed) || trimmed.startsWith('/')) return false;
  if (trimmed.startsWith('external-url://')) return false;
  const segments = trimmed.split('/');
  return segments.length >= 2 && !segments.some((s) => !s || s === '.' || s === '..') && segments[0] === userId;
}

export function isValidExternalMarker(storagePath: string | null | undefined, projectId: string): boolean {
  return typeof storagePath === 'string' && storagePath.trim() === `external-url://${projectId}`;
}

/**
 * Triggers a best-effort HTTPS health wake ping when free-tier cloud workers sleep on idle.
 * Target URL comes strictly from server-side WORKER_WAKE_URL secret (never user input).
 */
export async function wakeCloudWorkersIfConfigured(): Promise<void> {
  const wakeUrl = (Deno.env.get('WORKER_WAKE_URL') || '').trim();
  if (!wakeUrl || !wakeUrl.startsWith('https://')) return;
  try {
    await fetch(wakeUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(2500),
    });
  } catch {
    // non-fatal best-effort wake trigger
  }
}
