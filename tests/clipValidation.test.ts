import { describe, it, expect } from 'vitest';
import {
  normalizeViralityScore,
  resolveOverlappingClips,
  validateClipCandidate,
  parseAndValidateAIOutput,
} from '../src/services/ai/clipValidation';
import { DetectedMoment } from '../src/services/ai/aiTypes';

describe('Clip Validation & Normalization Unit Tests', () => {
  it('1. normalizes virality scores to 0-100 integer range', () => {
    expect(normalizeViralityScore(95.4)).toBe(95);
    expect(normalizeViralityScore(150)).toBe(100);
    expect(normalizeViralityScore(-20)).toBe(0);
    expect(normalizeViralityScore('invalid')).toBe(70);
    expect(normalizeViralityScore(NaN)).toBe(70);
  });

  it('2. validates timestamp ordering and bounds', () => {
    // Valid clip
    const valid = validateClipCandidate(
      {
        start_time: 10,
        end_time: 40,
        title: 'Valid Hook Test',
        virality_score: 90,
      },
      300
    );
    expect(valid.isValid).toBe(true);
    expect(valid.normalized?.start_time).toBe(10);
    expect(valid.normalized?.end_time).toBe(40);

    // Negative start time
    const neg = validateClipCandidate({ start_time: -5, end_time: 30, title: 'T' }, 300);
    expect(neg.isValid).toBe(false);
    expect(neg.error).toContain('negative');

    // Start >= End
    const inverted = validateClipCandidate({ start_time: 40, end_time: 20, title: 'T' }, 300);
    expect(inverted.isValid).toBe(false);
    expect(inverted.error).toContain('less than');

    // End time exceeds video duration
    const exceed = validateClipCandidate({ start_time: 200, end_time: 400, title: 'T' }, 300);
    expect(exceed.isValid).toBe(false);
    expect(exceed.error).toContain('exceeds actual video duration');

    // Below minimum duration (15s)
    const tooShort = validateClipCandidate({ start_time: 10, end_time: 18, title: 'T' }, 300);
    expect(tooShort.isValid).toBe(false);
    expect(tooShort.error).toContain('below minimum');
  });

  it('3. resolves overlapping clips by prioritizing highest virality score', () => {
    const clips: DetectedMoment[] = [
      {
        start_time: 10,
        end_time: 50, // 40s duration
        title: 'Clip A (Lower score)',
        hook: 'Hook A',
        virality_score: 80,
        reason: 'Good',
        category: 'insight',
        transcript_excerpt: 'Excerpt A',
      },
      {
        start_time: 15, // Heavily overlaps with Clip A (from 15 to 50s = 35s overlap)
        end_time: 55,
        title: 'Clip B (Higher score)',
        hook: 'Hook B',
        virality_score: 95,
        reason: 'Better',
        category: 'contrarian',
        transcript_excerpt: 'Excerpt B',
      },
      {
        start_time: 120, // Completely non-overlapping
        end_time: 160,
        title: 'Clip C (Independent)',
        hook: 'Hook C',
        virality_score: 88,
        reason: 'Great',
        category: 'educational',
        transcript_excerpt: 'Excerpt C',
      },
    ];

    const resolved = resolveOverlappingClips(clips);
    expect(resolved.length).toBe(2);
    // Clip B should be kept over Clip A because of higher score (95 vs 80)
    expect(resolved.some((c) => c.title.includes('Clip B'))).toBe(true);
    expect(resolved.some((c) => c.title.includes('Clip A'))).toBe(false);
    expect(resolved.some((c) => c.title.includes('Clip C'))).toBe(true);
  });

  it('4. parses and validates structured JSON output', () => {
    const rawJson = JSON.stringify({
      analysis_version: '1.0',
      language: 'en',
      video_duration: 300,
      clips: [
        {
          start_time: 25.0,
          end_time: 65.0,
          title: 'The AI Revolution Explained',
          hook: 'Why everyone got this wrong',
          virality_score: 94,
          reason: 'Contrarian framing with high curiosity',
          category: 'contrarian',
          transcript_excerpt: 'Most people think AI will replace jobs immediately...',
        },
      ],
    });

    const result = parseAndValidateAIOutput(rawJson, 300);
    expect(result.isValid).toBe(true);
    expect(result.validatedClips.length).toBe(1);
    expect(result.validatedClips[0].virality_score).toBe(94);
    expect(result.validatedClips[0].category).toBe('contrarian');
  });

  it('5. rejects invalid or malformed JSON payloads', () => {
    const malformed = '{ "analysis_version": "1.0", "clips": [ unclosed json ...';
    const result = parseAndValidateAIOutput(malformed, 300);
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain('Malformed JSON');

    const notAnObject = '["just", "an", "array"]';
    const result2 = parseAndValidateAIOutput(notAnObject, 300);
    expect(result2.isValid).toBe(false);
  });
});
