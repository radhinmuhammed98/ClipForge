import { describe, it, expect } from 'vitest';
import { TranscriptionService } from '../src/services/ai/transcriptionService';
import { NormalizedTranscript } from '../src/services/ai/aiTypes';

describe('Transcription Service Unit Tests', () => {
  it('1. normalizes standard timestamped segments', () => {
    const raw = {
      language: 'en',
      segments: [
        { start: 0.0, end: 4.5, text: ' Welcome to ClipForge Studio. ' },
        { start: 4.5, end: 11.2, text: ' Today we analyze video moments. ', speaker: 'Speaker 1' },
      ],
    };

    const normalized = TranscriptionService.normalizeTranscript(raw);
    expect(normalized.language).toBe('en');
    expect(normalized.segments.length).toBe(2);
    expect(normalized.segments[0].text).toBe('Welcome to ClipForge Studio.');
    expect(normalized.segments[1].speaker).toBe('Speaker 1');
    expect(normalized.durationSeconds).toBe(11.2);
    expect(normalized.fullText).toBe('Welcome to ClipForge Studio. Today we analyze video moments.');
  });

  it('2. handles chunked audio and applies accurate timestamp offsets', () => {
    // A 10-minute video chunk starting at 300 seconds (5 min in)
    const chunkData: NormalizedTranscript = {
      language: 'en',
      segments: [
        { start: 1.0, end: 5.5, text: 'This is within the second chunk.' },
        { start: 6.0, end: 12.0, text: 'Continuing explanation.' },
      ],
    };

    const offsetChunk = TranscriptionService.applyChunkOffset(chunkData, 300);

    // 1.0s in chunk -> 301.0s in global video
    expect(offsetChunk.segments[0].start).toBe(301.0);
    expect(offsetChunk.segments[0].end).toBe(305.5);
    // 6.0s in chunk -> 306.0s in global video
    expect(offsetChunk.segments[1].start).toBe(306.0);
    expect(offsetChunk.segments[1].end).toBe(312.0);
    expect(offsetChunk.durationSeconds).toBe(312.0);
  });

  it('3. merges multiple chunked transcripts seamlessly', () => {
    const chunk1: NormalizedTranscript = {
      language: 'en',
      segments: [{ start: 0.0, end: 15.0, text: 'Introductory thought.' }],
    };
    const chunk2: NormalizedTranscript = {
      language: 'en',
      segments: [{ start: 15.0, end: 32.0, text: 'Follow-up discussion point.' }],
    };

    const merged = TranscriptionService.mergeChunkedTranscripts([chunk1, chunk2]);
    expect(merged.segments.length).toBe(2);
    expect(merged.segments[0].end).toBe(15.0);
    expect(merged.segments[1].start).toBe(15.0);
    expect(merged.durationSeconds).toBe(32.0);
    expect(merged.fullText).toBe('Introductory thought. Follow-up discussion point.');
  });

  it('4. handles non-speech or empty audio gracefully', () => {
    const emptyResult = TranscriptionService.normalizeTranscript({ language: 'en', segments: [] });
    expect(emptyResult.segments.length).toBe(0);
    expect(emptyResult.fullText).toBe('');
    expect(emptyResult.durationSeconds).toBe(0);

    const invalid = TranscriptionService.normalizeTranscript(null);
    expect(invalid.segments.length).toBe(0);
  });
});
