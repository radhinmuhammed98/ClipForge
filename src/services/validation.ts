export interface UrlValidationResult {
  isValid: boolean;
  provider?: 'youtube' | 'vimeo' | 'gdrive' | 'direct' | 'unknown';
  videoId?: string;
  errorMessage?: string;
}

export function validateVideoUrl(url: string): UrlValidationResult {
  const trimmed = url.trim();
  if (!trimmed) {
    return { isValid: false, errorMessage: 'Please enter a video URL' };
  }

  try {
    const parsed = new URL(trimmed);

    if (parsed.protocol !== 'https:') {
      return {
        isValid: false,
        errorMessage: 'Secure HTTPS URL required (must start with https://)',
      };
    }

    if (parsed.username || parsed.password) {
      return {
        isValid: false,
        errorMessage: 'Credentials inside video URL are not allowed',
      };
    }

    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    const isPrivateIp = Boolean(
      ipv4 &&
        (Number(ipv4[1]) === 0 ||
          Number(ipv4[1]) === 10 ||
          Number(ipv4[1]) === 127 ||
          (Number(ipv4[1]) === 169 && Number(ipv4[2]) === 254) ||
          (Number(ipv4[1]) === 172 && Number(ipv4[2]) >= 16 && Number(ipv4[2]) <= 31) ||
          (Number(ipv4[1]) === 192 && Number(ipv4[2]) === 168))
    );
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === '::1' ||
      isPrivateIp
    ) {
      return {
        isValid: false,
        errorMessage: 'Local or private network video URLs are not permitted',
      };
    }

    // Only public YouTube URLs are supported alongside direct video file uploads
    const ytMatch = trimmed.match(
      /^https:\/\/(?:(?:www\.|m\.)?youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/
    );
    if (ytMatch && ytMatch[1]) {
      return {
        isValid: true,
        provider: 'youtube',
        videoId: ytMatch[1],
      };
    }

    return {
      isValid: false,
      errorMessage: 'Only public YouTube HTTPS links (youtube.com / youtu.be) or direct video file uploads are supported.',
    };
  } catch {
    return {
      isValid: false,
      errorMessage: 'Please enter a valid, well-formed URL (e.g. https://www.youtube.com/watch?v=...)'
    };
  }
}

export interface FileValidationResult {
  isValid: boolean;
  errorMessage?: string;
  fileDetails?: {
    name: string;
    sizeBytes: number;
    mimeType: string;
    extension: string;
  };
}

export const SUPPORTED_VIDEO_EXTENSIONS = ['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v'];
export const SUPPORTED_MIME_TYPES = [
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'video/x-msvideo'
];
export const DEFAULT_MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB free-tier upload cap
export const MAX_FILE_SIZE_BYTES = DEFAULT_MAX_FILE_SIZE_BYTES;

export function validateVideoFile(
  file: File,
  maxSizeBytes: number = DEFAULT_MAX_FILE_SIZE_BYTES
): FileValidationResult {
  if (!file) {
    return { isValid: false, errorMessage: 'No file selected' };
  }

  const name = file.name;
  const ext = ('.' + name.split('.').pop()?.toLowerCase()) || '';

  const isExtSupported = SUPPORTED_VIDEO_EXTENSIONS.includes(ext);
  const isMimeSupported = SUPPORTED_MIME_TYPES.includes(file.type) || file.type.startsWith('video/');

  if (!isExtSupported && !isMimeSupported) {
    return {
      isValid: false,
      errorMessage: `Unsupported video format (${ext || file.type || 'unknown'}). Supported: MP4, MOV, WEBM, MKV`
    };
  }

  const limit = Number.isFinite(maxSizeBytes) && maxSizeBytes > 0 ? maxSizeBytes : DEFAULT_MAX_FILE_SIZE_BYTES;
  if (file.size > limit) {
    const limitMb = Math.round(limit / (1024 * 1024));
    const selectedMb = (file.size / (1024 * 1024)).toFixed(1);
    return {
      isValid: false,
      errorMessage: `File exceeds your plan upload limit of ${limitMb} MB (Selected: ${selectedMb} MB)`
    };
  }

  if (file.size === 0) {
    return {
      isValid: false,
      errorMessage: 'The selected file is empty (0 bytes)'
    };
  }

  return {
    isValid: true,
    fileDetails: {
      name: file.name,
      sizeBytes: file.size,
      mimeType: file.type || 'video/mp4',
      extension: ext
    }
  };
}

/**
 * Inspects actual leading magic bytes in the browser to reject spoofed non-video files
 * before uploading to cloud storage.
 */
export async function validateVideoFileSignature(
  file: File,
  maxSizeBytes: number = DEFAULT_MAX_FILE_SIZE_BYTES
): Promise<FileValidationResult> {
  const basic = validateVideoFile(file, maxSizeBytes);
  if (!basic.isValid) return basic;

  if (typeof file.slice !== 'function') {
    return basic;
  }

  try {
    const headerBuf = await file.slice(0, 16).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    if (bytes.length < 4) {
      return { isValid: false, errorMessage: 'File is too small to contain a valid video header.' };
    }

    const ascii = (start: number, end: number) =>
      String.fromCharCode(...bytes.slice(start, Math.min(end, bytes.length)));

    const isMp4OrMov = bytes.length >= 8 && ascii(4, 8) === 'ftyp';
    const isWebmOrMkv =
      bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    const isAvi = bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ';

    if (!isMp4OrMov && !isWebmOrMkv && !isAvi) {
      return {
        isValid: false,
        errorMessage: 'File content does not match a valid MP4, MOV, WebM, MKV, or AVI container.',
      };
    }

    return basic;
  } catch {
    return basic;
  }
}
