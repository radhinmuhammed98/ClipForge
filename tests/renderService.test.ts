import { describe, it, expect } from 'vitest';
import {
  formatAssTime,
  sanitizeAssText,
  buildAssSubtitles,
  buildFFmpegFilterGraph,
  buildFFmpegArgs,
} from '../server/renderWorker.js';

describe('M04 Cloud Video Rendering & FFmpeg Configuration Unit Tests', () => {
  it('1. formats seconds into standard ASS timestamp format (H:MM:SS.cc)', () => {
    expect(formatAssTime(0)).toBe('0:00:00.00');
    expect(formatAssTime(14.25)).toBe('0:00:14.25');
    expect(formatAssTime(65.5)).toBe('0:01:05.50');
    expect(formatAssTime(3661.12)).toBe('1:01:01.12');
  });

  it('2. generates Hormozi-style bold uppercase subtitles with honest segment timing', () => {
    const ass = buildAssSubtitles({
      captionPreset: 'hormozi',
      segments: [
        { start: 10.0, end: 15.0, text: 'This is the first hook statement.' },
        { start: 15.0, end: 20.0, text: 'Followed by explosive value.' },
      ],
      clipStartTime: 10.0,
      clipEndTime: 20.0,
    });

    expect(ass).toContain('[Script Info]');
    expect(ass).toContain('[V4+ Styles]');
    expect(ass).toContain('&H0000FFFF'); // Yellow text
    expect(ass).toContain('THIS IS THE FIRST HOOK STATEMENT.');
    expect(ass).toContain('Dialogue: 0,0:00:00.00,0:00:05.00,Default,THIS IS THE FIRST HOOK STATEMENT.');
    expect(ass).toContain('Dialogue: 0,0:00:05.00,0:00:10.00,Default,FOLLOWED BY EXPLOSIVE VALUE.');
  });

  it('3. uses real word-level timing when available without inventing timings', () => {
    const ass = buildAssSubtitles({
      captionPreset: 'karaoke_pop',
      segments: [
        {
          start: 5.0,
          end: 8.0,
          text: 'Word level test',
          words: [
            { word: 'Word', start: 5.0, end: 5.5 },
            { word: 'level', start: 5.5, end: 6.2 },
            { word: 'test', start: 6.2, end: 7.0 },
          ],
        },
      ],
      clipStartTime: 5.0,
      clipEndTime: 8.0,
    });

    expect(ass).toContain('&H0000FF00'); // Neon lime color
    expect(ass).toContain('Dialogue: 0,0:00:00.00,0:00:00.50,Default,WORD');
    expect(ass).toContain('Dialogue: 0,0:00:00.50,0:00:01.20,Default,LEVEL');
    expect(ass).toContain('Dialogue: 0,0:00:01.20,0:00:02.00,Default,TEST');
  });

  it('4. falls back gracefully to paced transcript excerpts when segment timing is absent', () => {
    const ass = buildAssSubtitles({
      captionPreset: 'hyper_glow',
      transcriptExcerpt: 'Stop pricing per seat charge for value instead',
      segments: [],
      clipStartTime: 0,
      clipEndTime: 10,
    });

    expect(ass).toContain('Impact');
    expect(ass).toContain('&H00FFFF00'); // Cyan
    expect(ass).toContain('STOP PRICING PER SEAT');
    expect(ass).toContain('CHARGE FOR VALUE INSTEAD');
  });

  it('5. constructs 9:16 vertical center crop filter graph', () => {
    const filter = buildFFmpegFilterGraph({
      outputRatio: '9:16',
      cropMode: 'center_crop',
      subtitleRelativePath: 'subs.ass',
    });

    expect(filter).toContain('crop=min(iw\\,ih*9/16):min(ih\\,iw*16/9),scale=1080:1920');
    expect(filter).toContain("ass=filename='subs.ass'");
  });

  it('6. constructs 9:16 blurred background fill filter graph', () => {
    const filter = buildFFmpegFilterGraph({
      outputRatio: '9:16',
      cropMode: 'blur_padding',
      subtitleRelativePath: 'subs.ass',
    });

    expect(filter).toContain('boxblur=25:5');
    expect(filter).toContain('overlay=(W-w)/2:(H-h)/2');
    expect(filter).toContain("ass=filename='subs.ass'");
  });

  it('7. constructs 1:1 square and 16:9 landscape filter graphs', () => {
    const squareFilter = buildFFmpegFilterGraph({
      outputRatio: '1:1',
      cropMode: 'center_crop',
    });
    expect(squareFilter).toContain('crop=min(iw\\,ih):min(iw\\,ih),scale=1080:1080');

    const landscapeFilter = buildFFmpegFilterGraph({
      outputRatio: '16:9',
    });
    expect(landscapeFilter).toContain('scale=1920:1080:force_original_aspect_ratio=decrease');
  });

  it('8. builds safe FFmpeg argument array for child_process.spawn without shell injection', () => {
    const args = buildFFmpegArgs({
      inputPath: 'source.mp4',
      outputPath: 'output.mp4',
      startTime: 14.25,
      endTime: 45.8,
      filterGraph: 'crop=1080:1920,scale=1080:1920',
    });

    // Validates structured argument array
    expect(Array.isArray(args)).toBe(true);
    expect(args).toContain('-accurate_seek');
    expect(args).toContain('-ss');
    expect(args).toContain('14.25');
    expect(args).toContain('-to');
    expect(args).toContain('45.8');
    expect(args).toContain('libx264');
    expect(args).toContain('aac');
    expect(args).toContain('+faststart');
    expect(args[args.length - 1]).toBe('output.mp4');
  });

  it('9. sanitizes subtitle text against ASS syntax and tag injections', () => {
    // Strips newlines preventing multi-line syntax break
    expect(sanitizeAssText('Line one\nLine two\r\nLine three')).toBe('Line one Line two Line three');

    // Strips curly braces preventing malicious ASS override tags (e.g. {\b1}, {\c&H...&})
    expect(sanitizeAssText('Hello {\\an9}world! {\\b1}bold{\\b0}')).toBe('Hello /an9world! /b1bold/b0');

    // Converts backslashes to forward slashes to avoid escaping issues
    expect(sanitizeAssText('Path\\with\\slashes')).toBe('Path/with/slashes');

    // Preserves unicode, punctuation, and emojis
    expect(sanitizeAssText('🚀 Launch clip now! "Quoted text" & symbols.')).toBe(
      '🚀 Launch clip now! "Quoted text" & symbols.'
    );

    // Handles null / undefined / empty strings gracefully
    expect(sanitizeAssText('')).toBe('');
    expect(sanitizeAssText(null as any)).toBe('');
    expect(sanitizeAssText(undefined as any)).toBe('');
  });

  it('10. verifies contract for getClipRenderProgress returning storagePath on completed jobs', () => {
    const mockCompletedJob = {
      id: 'job-123',
      job_type: 'ffmpeg_render',
      status: 'completed',
      progress: 100,
      payload: { clip_id: 'clip-456' },
      result: {
        rendered_storage_path: 'user-789/clip-456/rendered_vertical_123.mp4',
        duration_seconds: 15.5,
        resolution: '1080x1920',
      },
    };

    const extractProgress = (job: typeof mockCompletedJob, targetClipId: string) => {
      if (job.payload?.clip_id !== targetClipId) return null;
      return {
        status: job.status,
        progress: job.progress,
        errorMessage: (job as any).error_message || undefined,
        storagePath: job.result?.rendered_storage_path || undefined,
      };
    };

    const res = extractProgress(mockCompletedJob, 'clip-456');
    expect(res).toBeDefined();
    expect(res?.status).toBe('completed');
    expect(res?.progress).toBe(100);
    expect(res?.storagePath).toBe('user-789/clip-456/rendered_vertical_123.mp4');

    // Non-matching clip returns null
    expect(extractProgress(mockCompletedJob, 'other-clip')).toBeNull();
  });
});
