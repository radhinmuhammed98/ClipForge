import { describe, it, expect } from 'vitest';
import { MomentDetectionService } from '../src/services/ai/momentDetectionService';
import { GeminiClient } from '../src/services/ai/geminiClient';
import { AIAnalysisRequest, DetectedMoment } from '../src/services/ai/aiTypes';

describe('Moment Detection Service & Orchestration Tests', () => {
  const sampleRequest: AIAnalysisRequest = {
    projectId: 'test-proj-001',
    userId: 'test-user-001',
    videoDurationSeconds: 180,
    outputRatio: '9:16',
    workflow: 'review_first',
    captionPreset: 'hormozi',
    targetLength: '30_60s',
    language: 'English',
    transcript: {
      language: 'en',
      segments: [
        { start: 0, end: 15, text: 'The biggest lie told to startup founders is you need venture capital.' },
        { start: 15, end: 45, text: 'Bootstrapping gives you full control and product discipline.' },
        { start: 45, end: 90, text: 'When you take capital too early, you spend it on vanity marketing.' },
      ],
      fullText: 'The biggest lie told to startup founders is you need venture capital. Bootstrapping gives you full control and product discipline. When you take capital too early, you spend it on vanity marketing.',
      durationSeconds: 90,
    },
  };

  it('1. generates rigorous OpusClip-grade system instructions', () => {
    const prompt = GeminiClient.getSystemInstructions(sampleRequest);
    expect(prompt).toContain('ClipForge AI');
    expect(prompt).toContain('First 3 Seconds');
    expect(prompt).toContain('Natural Speech Boundaries');
    expect(prompt).toContain('Self-Contained Narrative Arc');
    expect(prompt).toContain('30_60s');
    expect(prompt).toContain('9:16');
  });

  it('2. throws an actionable error when no API keys are configured', async () => {
    const service = new MomentDetectionService({});
    await expect(service.analyzeVideo(sampleRequest)).rejects.toThrow(
      /No AI provider credentials configured/
    );
  });

  it('3. rejects empty transcripts with clear message', async () => {
    const service = new MomentDetectionService({ geminiApiKey: 'test-key' });
    const emptyRequest = { ...sampleRequest, transcript: { language: 'en', segments: [] } };
    await expect(service.analyzeVideo(emptyRequest)).rejects.toThrow(
      /A timestamped transcript is required/
    );
  });

  it('4. maps detected AI moments correctly into database clip rows', () => {
    const moments: DetectedMoment[] = [
      {
        start_time: 15.2,
        end_time: 48.8,
        title: 'Why VC kills 80% of startups',
        hook: 'The biggest lie told to founders',
        virality_score: 93,
        reason: 'Contrarian statement with high debate potential',
        category: 'contrarian',
        transcript_excerpt: 'Bootstrapping gives you full control and product discipline.',
      },
    ];

    const rows = MomentDetectionService.mapMomentsToClipRows(
      moments,
      'proj-123',
      'user-456',
      'Founder Keynote',
      '9:16',
      'hormozi',
      'raw-videos/user-456/proj-123/master.mp4'
    );

    expect(rows.length).toBe(1);
    expect(rows[0].project_id).toBe('proj-123');
    expect(rows[0].user_id).toBe('user-456');
    expect(rows[0].title).toBe('Why VC kills 80% of startups');
    expect(rows[0].hook).toBe('The biggest lie told to founders');
    expect(rows[0].category).toBe('contrarian');
    expect(rows[0].start_time).toBe(15);
    expect(rows[0].end_time).toBe(49);
    expect(rows[0].duration_seconds).toBe(34);
    expect(rows[0].virality_score).toBe(93);
    expect(rows[0].storage_path).toBe('raw-videos/user-456/proj-123/master.mp4');
    expect(rows[0].status).toBe('ready');
  });
});
