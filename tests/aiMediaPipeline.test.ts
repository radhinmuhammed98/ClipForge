import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  inferMediaMimeType,
  selectGeminiMediaStrategy,
  prepareUploadedMediaForGemini,
  uploadFileToGeminiFilesApi,
  deleteGeminiFile,
  cleanupLocalFiles,
  validateAndCleanClips,
  DIRECT_VIDEO_MAX_BYTES,
} from '../server/aiMediaPipeline.js';

describe('ClipForge Real Media AI Pipeline', () => {
  const createdTempFiles: string[] = [];

  afterEach(() => {
    cleanupLocalFiles(createdTempFiles);
    createdTempFiles.length = 0;
    vi.restoreAllMocks();
  });

  describe('MIME & Media Strategy Selection', () => {
    it('infers expected MIME types for supported containers', () => {
      expect(inferMediaMimeType('user/project/video.mp4')).toBe('video/mp4');
      expect(inferMediaMimeType('user/project/clip.mov')).toBe('video/quicktime');
      expect(inferMediaMimeType('user/project/recording.webm')).toBe('video/webm');
      expect(inferMediaMimeType('user/project/podcast.mp3')).toBe('audio/mpeg');
      expect(inferMediaMimeType('unknownfile', 'video/mp4')).toBe('video/mp4');
    });

    it('uses direct video upload for videos <= 45 MB so Gemini inspects video and audio', () => {
      const plan = selectGeminiMediaStrategy({
        filePath: 'sample.mp4',
        sizeBytes: 12 * 1024 * 1024,
        hasAudio: true,
        hasVideo: true,
      });

      expect(plan).toEqual({
        strategy: 'direct_video',
        mimeType: 'video/mp4',
        mode: 'uploaded_video',
      });
    });

    it('extracts compressed audio for oversized videos with an audio track', () => {
      const plan = selectGeminiMediaStrategy({
        filePath: 'long_podcast.mp4',
        sizeBytes: DIRECT_VIDEO_MAX_BYTES + 1024,
        hasAudio: true,
        hasVideo: true,
      });

      expect(plan).toEqual({
        strategy: 'extract_audio',
        mimeType: 'audio/mpeg',
        mode: 'uploaded_audio',
      });
    });

    it('creates a low-bitrate visual proxy for oversized silent videos', () => {
      const plan = selectGeminiMediaStrategy({
        filePath: 'silent_screen_recording.mp4',
        sizeBytes: DIRECT_VIDEO_MAX_BYTES + 2048,
        hasAudio: false,
        hasVideo: true,
      });

      expect(plan).toEqual({
        strategy: 'transcode_video_proxy',
        mimeType: 'video/mp4',
        mode: 'uploaded_video_proxy',
      });
    });

    it('rejects files with neither video nor audio streams', () => {
      expect(() =>
        selectGeminiMediaStrategy({
          filePath: 'corrupt.mp4',
          sizeBytes: 500,
          hasAudio: false,
          hasVideo: false,
        })
      ).toThrow(/readable video or audio stream/i);
    });
  });

  describe('prepareUploadedMediaForGemini', () => {
    it('downloads signed storage media, probes true duration via ffprobe, and cleans temp files', async () => {
      const fakeMp4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x20]), Buffer.from('ftypmp4200000000mp42isom', 'ascii')]);
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        headers: { get: () => String(fakeMp4.length) },
        arrayBuffer: async () => fakeMp4.buffer.slice(fakeMp4.byteOffset, fakeMp4.byteOffset + fakeMp4.byteLength),
      });

      const mockRunCmd = vi.fn().mockResolvedValue(
        JSON.stringify({
          format: { duration: '187.6' },
          streams: [{ codec_type: 'video' }, { codec_type: 'audio' }],
        })
      );

      const prepared = await prepareUploadedMediaForGemini({
        signedUrl: 'https://staging-signed.example/raw-videos/u1/demo.mp4?token=secret',
        storagePath: 'u1/demo.mp4',
        projectId: 'proj-123',
        tempDir: os.tmpdir(),
        fetchImpl: mockFetch,
        runCmd: mockRunCmd,
      });

      createdTempFiles.push(...prepared.tempFilesToUnlink);

      expect(prepared.mode).toBe('uploaded_video');
      expect(prepared.mimeType).toBe('video/mp4');
      expect(prepared.durationSeconds).toBe(188);
      expect(prepared.sizeBytes).toBe(fakeMp4.length);
      expect(fs.existsSync(prepared.uploadPath)).toBe(true);
      expect(mockRunCmd).toHaveBeenCalledWith(
        'ffprobe',
        expect.arrayContaining(['-of', 'json', prepared.uploadPath]),
        expect.any(Object)
      );

      cleanupLocalFiles(prepared.tempFilesToUnlink);
      expect(fs.existsSync(prepared.uploadPath)).toBe(false);
    });
  });

  describe('Gemini Files API Resumable Lifecycle', () => {
    it('uploads media, polls PROCESSING -> ACTIVE, and deletes file cleanly', async () => {
      const tmpPath = path.join(os.tmpdir(), `clipforge_test_upload_${Date.now()}.mp4`);
      fs.writeFileSync(tmpPath, Buffer.from('test-media-bytes'));
      createdTempFiles.push(tmpPath);

      const mockFetch = vi
        .fn()
        // 1. Resumable upload initiation
        .mockResolvedValueOnce({
          ok: true,
          headers: { get: (h: string) => (h.toLowerCase() === 'x-goog-upload-url' ? 'https://upload.example/session-1' : null) },
        })
        // 2. Upload finalize -> PROCESSING
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            file: {
              name: 'files/abc123',
              uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
              state: 'PROCESSING',
              mimeType: 'video/mp4',
            },
          }),
        })
        // 3. Poll -> ACTIVE
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            name: 'files/abc123',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
            state: 'ACTIVE',
            mimeType: 'video/mp4',
          }),
        })
        // 4. DELETE cleanup
        .mockResolvedValueOnce({
          ok: true,
        });

      const uploaded = await uploadFileToGeminiFilesApi({
        filePath: tmpPath,
        mimeType: 'video/mp4',
        displayName: 'clipforge_test.mp4',
        geminiApiKey: 'test-gemini-key',
        fetchImpl: mockFetch,
        pollIntervalMs: 1,
      });

      expect(uploaded.name).toBe('files/abc123');
      expect(uploaded.uri).toContain('files/abc123');
      expect(mockFetch).toHaveBeenCalledTimes(3);

      const deleted = await deleteGeminiFile(uploaded.name, 'test-gemini-key', { fetchImpl: mockFetch });
      expect(deleted).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(4);
      expect(mockFetch.mock.calls[3][1]).toEqual(
        expect.objectContaining({
          method: 'DELETE',
          headers: expect.objectContaining({ 'x-goog-api-key': 'test-gemini-key' }),
        })
      );
    });

    it('throws an explicit error if Gemini file processing enters FAILED state', async () => {
      const tmpPath = path.join(os.tmpdir(), `clipforge_test_fail_${Date.now()}.mp4`);
      fs.writeFileSync(tmpPath, Buffer.from('bad-media-bytes'));
      createdTempFiles.push(tmpPath);

      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          headers: { get: () => 'https://upload.example/session-2' },
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            file: {
              name: 'files/failed999',
              state: 'FAILED',
            },
          }),
        });

      await expect(
        uploadFileToGeminiFilesApi({
          filePath: tmpPath,
          mimeType: 'video/mp4',
          displayName: 'bad.mp4',
          geminiApiKey: 'test-gemini-key',
          fetchImpl: mockFetch,
        })
      ).rejects.toThrow(/unexpected state "FAILED"/i);
    });
  });

  describe('validateAndCleanClips', () => {
    it('clamps boundaries to real duration, drops < 10s / invalid bounds, and prevents overlaps', () => {
      const rawClips = [
        { start_time: 5, end_time: 35, title: 'Hook A', virality_score: 92 },
        // Overlaps Hook A by 3 seconds with lower virality -> should be dropped
        { start_time: 32, end_time: 60, title: 'Overlapping Weak', virality_score: 70 },
        // Too short (< 10s) -> dropped
        { start_time: 65, end_time: 72, title: 'Too Short', virality_score: 99 },
        // Starts past video end -> dropped
        { start_time: 125, end_time: 150, title: 'Out Of Bounds', virality_score: 95 },
        // Extends slightly past 120s -> clamped to 120s (40s long -> kept)
        { start_time: 80, end_time: 135, title: 'Clamped Finale', virality_score: 88 },
      ];

      const cleaned = validateAndCleanClips(rawClips, 120);
      expect(cleaned).toHaveLength(2);
      expect(cleaned[0]).toMatchObject({
        title: 'Hook A',
        start_time: 5,
        end_time: 35,
        duration_seconds: 30,
      });
      expect(cleaned[1]).toMatchObject({
        title: 'Clamped Finale',
        start_time: 80,
        end_time: 120,
        duration_seconds: 40,
      });
    });
  });

  describe('aiWorker uploaded media integration contract', () => {
    it('routes uploaded raw-videos projects through real media preparation & Gemini Files API', () => {
      const workerContent = fs.readFileSync(path.resolve(__dirname, '../server/aiWorker.js'), 'utf-8');
      expect(workerContent).toContain('prepareUploadedMediaForGemini');
      expect(workerContent).toContain('uploadFileToGeminiFilesApi');
      expect(workerContent).toContain('deleteGeminiFile');
      expect(workerContent).toContain('analyzed_media: Boolean(uploadedGeminiMedia)');
    });
  });
});
