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
  parseVttToSentenceSegments,
  parseJson3Subtitles,
  clusterCommentHotspots,
  parseLiveChatReplayJson,
  detectLiveChatSpikes,
  snapClipsToSentenceBoundaries,
  formatMultiSignalPromptContext,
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

  describe('Multi-signal YouTube & transcript discovery', () => {
    it('clusters explicit MM:SS and HH:MM:SS viewer comment timestamps into 15s hotspot buckets capped cleanly', () => {
      const comments = [
        { text: '1:22 was hilarious!! 😂', like_count: 150 },
        { text: 'Skip to 01:28 for the real drop', like_count: 40 },
        { text: 'Best part at 01:17 and 1:29', like_count: 10 }, // same bucket 75..90 counted once per commenter
        { text: 'Wait 0:04:10 changed everything!', like_count: 300 },
        { text: '99:59 out of duration should be ignored', like_count: 500 },
      ];

      const hotspots = clusterCommentHotspots(comments, { maxComments: 100, videoDuration: 600 });
      expect(hotspots).toHaveLength(2);
      expect(hotspots[0]).toMatchObject({
        bucketStart: 75,
        bucketEnd: 90,
        formattedRange: '01:15 - 01:30',
        mentionCount: 3,
      });
      expect(hotspots[1]).toMatchObject({
        bucketStart: 240,
        bucketEnd: 255,
        formattedRange: '04:00 - 04:15',
        mentionCount: 1,
      });
    });

    it('detects live-chat velocity spikes (>2.5x rolling average per 10s window) and merges adjacent spike windows', () => {
      const ndjsonLines = [];
      // Baseline steady traffic: ~2 msgs every 10s from 0s to 80s
      for (let sec = 0; sec < 80; sec += 5) {
        if (sec >= 30 && sec < 50) continue; // reserve 30-50s for huge spike
        ndjsonLines.push(JSON.stringify({
          replayChatItemAction: {
            videoOffsetTimeMsec: String(sec * 1000),
            actions: [{ addChatItemAction: { item: { liveChatTextMessageRenderer: { message: { runs: [{ text: 'nice' }] } } } } }],
          },
        }));
      }
      // Huge burst during 30s..49s: 8 msgs in [30,40) and 7 msgs in [40,50)
      for (let i = 0; i < 8; i++) {
        ndjsonLines.push(JSON.stringify({
          replayChatItemAction: {
            videoOffsetTimeMsec: String(31000 + i * 800),
            actions: [{ addChatItemAction: { item: { liveChatTextMessageRenderer: { message: { runs: [{ text: 'INSANE HOOK!!' }] } } } } }],
          },
        }));
      }
      for (let i = 0; i < 7; i++) {
        ndjsonLines.push(JSON.stringify({
          replayChatItemAction: {
            videoOffsetTimeMsec: String(41000 + i * 900),
            actions: [{ addChatItemAction: { item: { liveChatTextMessageRenderer: { message: { runs: [{ text: 'CLIP THIS' }] } } } } }],
          },
        }));
      }

      const messages = parseLiveChatReplayJson(ndjsonLines.join('\n'));
      expect(messages.length).toBeGreaterThan(20);

      const spikes = detectLiveChatSpikes(messages, { windowSeconds: 10, spikeMultiplier: 2.5 });
      expect(spikes.length).toBeGreaterThanOrEqual(1);
      expect(spikes[0]).toMatchObject({
        start: 30,
        end: 50,
        formattedRange: '00:30 - 00:50',
      });
      expect(spikes[0].spikeRatio).toBeGreaterThan(2.5);
    });

    it('parses WebVTT (with rolling auto-caption deduplication) and json3 subtitles into clean [MM:SS] sentences', () => {
      const sampleVtt = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:03.200
This is why most startups fail

00:00:03.200 --> 00:00:05.500
This is why most startups fail
in the first ninety days.

00:00:07.500 --> 00:00:10.000
Here is how you fix it.
`;
      const vttSegments = parseVttToSentenceSegments(sampleVtt);
      expect(vttSegments).toHaveLength(2);
      expect(vttSegments[0]).toMatchObject({
        start: 1,
        end: 5.5,
        formattedStart: '00:01',
        text: 'This is why most startups fail in the first ninety days.',
      });
      expect(vttSegments[1]).toMatchObject({
        start: 7.5,
        end: 10,
        formattedStart: '00:07',
        text: 'Here is how you fix it.',
      });

      const json3Segments = parseJson3Subtitles({
        events: [
          {
            tStartMs: 2000,
            dDurationMs: 2500,
            segs: [
              { utf8: 'Never ', tOffsetMs: 0 },
              { utf8: 'ship ', tOffsetMs: 600 },
              { utf8: 'broken ', tOffsetMs: 1200 },
              { utf8: 'code.', tOffsetMs: 1900 },
            ],
          },
        ],
      });
      expect(json3Segments).toHaveLength(1);
      expect(json3Segments[0].text).toBe('Never ship broken code.');
      expect(json3Segments[0].words).toHaveLength(4);

      const promptContext = formatMultiSignalPromptContext({
        segments: vttSegments,
        commentHotspots: [{ formattedRange: '00:05 - 00:20', mentionCount: 4, weightedScore: 10, sampleQuotes: ['0:07 gold'] }],
        chatSpikes: [{ formattedRange: '00:30 - 00:40', spikeRatio: 4.1, peakCount: 15, samples: ['W'] }],
      });
      expect(promptContext).toContain('Transcript:\n[00:01] This is why most startups fail');
      expect(promptContext).toContain('Audience Engagement Hotspots:');
      expect(promptContext).toContain('Comment Timestamp Cluster');
      expect(promptContext).toContain('Live Chat Velocity Spike');
    });

    it('snaps mid-sentence clip start and end boundaries cleanly to sentence starts and ends without overlap', () => {
      const sentenceSegments = [
        { start: 2.0, end: 8.0, text: 'First sentence finishes here.' },
        { start: 8.5, end: 15.0, text: 'Second hook starts strongly.' },
        { start: 15.2, end: 22.8, text: 'Third punchline lands cleanly.' },
        { start: 24.0, end: 36.0, text: 'Fourth deep dive begins now.' },
      ];

      const rawClips = [
        {
          start_time: 10.1, // cuts mid-way inside Second sentence (8.5..15.0) -> snap back to 8.5
          end_time: 21.4, // cuts mid-way inside Third sentence (15.2..22.8) -> snap forward to 22.8
          title: 'Clean Hook Clip',
          virality_score: 92,
        },
      ];

      const snapped = snapClipsToSentenceBoundaries(rawClips, sentenceSegments, {
        maxSnapSeconds: 3.0,
        minClipDuration: 10,
        videoDuration: 40,
      });

      expect(snapped).toHaveLength(1);
      expect(snapped[0].start_time).toBe(8.5);
      expect(snapped[0].end_time).toBe(22.8);
      expect(snapped[0].duration_seconds).toBe(14.3);
    });
  });
});
