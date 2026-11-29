import { NormalizedTranscript, TranscriptSegment } from './aiTypes';

export class TranscriptionService {
  /**
   * Normalizes raw speech-to-text response into standardized NormalizedTranscript.
   */
  public static normalizeTranscript(rawInput: unknown): NormalizedTranscript {
    if (!rawInput || typeof rawInput !== 'object') {
      return {
        language: 'en',
        segments: [],
        fullText: '',
        durationSeconds: 0,
      };
    }

    const inputObj = rawInput as Record<string, any>;
    const language = (inputObj.language || inputObj.lang || 'en').toString().toLowerCase();
    const rawSegments = Array.isArray(inputObj.segments)
      ? inputObj.segments
      : Array.isArray(inputObj.words)
      ? this.groupWordsIntoSegments(inputObj.words)
      : [];

    const normalizedSegments: TranscriptSegment[] = [];

    for (const raw of rawSegments) {
      if (!raw || typeof raw !== 'object') continue;

      const start = typeof raw.start === 'number' ? raw.start : parseFloat(raw.start || '0');
      const end = typeof raw.end === 'number' ? raw.end : parseFloat(raw.end || '0');
      const text = (raw.text || raw.content || '').toString().trim();
      const speaker = raw.speaker ? raw.speaker.toString().trim() : undefined;

      if (!isNaN(start) && !isNaN(end) && end >= start && text.length > 0) {
        normalizedSegments.push({
          start: Math.round(start * 100) / 100,
          end: Math.round(end * 100) / 100,
          text,
          speaker,
        });
      }
    }

    // Sort chronologically
    normalizedSegments.sort((a, b) => a.start - b.start);

    const fullText = normalizedSegments.map((s) => s.text).join(' ');
    const durationSeconds =
      normalizedSegments.length > 0
        ? normalizedSegments[normalizedSegments.length - 1].end
        : 0;

    return {
      language,
      segments: normalizedSegments,
      fullText,
      durationSeconds,
    };
  }

  /**
   * Offsets chunked transcript segments by a chunk's start time offset in seconds.
   * Ensures that chunked processing (e.g. for videos over 15 minutes) preserves
   * the exact global timestamp alignment of the original master video.
   */
  public static applyChunkOffset(
    chunkTranscript: NormalizedTranscript,
    offsetSeconds: number
  ): NormalizedTranscript {
    const offsetSegments = chunkTranscript.segments.map((seg) => ({
      ...seg,
      start: Math.round((seg.start + offsetSeconds) * 100) / 100,
      end: Math.round((seg.end + offsetSeconds) * 100) / 100,
    }));

    return {
      ...chunkTranscript,
      segments: offsetSegments,
      durationSeconds:
        offsetSegments.length > 0
          ? offsetSegments[offsetSegments.length - 1].end
          : chunkTranscript.durationSeconds,
    };
  }

  /**
   * Merges multiple chunked transcripts into a single coherent master transcript.
   */
  public static mergeChunkedTranscripts(chunks: NormalizedTranscript[]): NormalizedTranscript {
    if (chunks.length === 0) {
      return { language: 'en', segments: [], fullText: '', durationSeconds: 0 };
    }

    const primaryLanguage = chunks[0].language || 'en';
    const allSegments: TranscriptSegment[] = [];

    for (const chunk of chunks) {
      allSegments.push(...chunk.segments);
    }

    allSegments.sort((a, b) => a.start - b.start);
    const fullText = allSegments.map((s) => s.text).join(' ');
    const durationSeconds =
      allSegments.length > 0 ? allSegments[allSegments.length - 1].end : 0;

    return {
      language: primaryLanguage,
      segments: allSegments,
      fullText,
      durationSeconds,
    };
  }

  /**
   * Helper to group word-level timestamps into natural sentence/clause segments.
   */
  private static groupWordsIntoSegments(rawWords: any[]): TranscriptSegment[] {
    const segments: TranscriptSegment[] = [];
    let currentWords: string[] = [];
    let segStart = 0;
    let segEnd = 0;
    let currentSpeaker: string | undefined = undefined;

    for (let i = 0; i < rawWords.length; i++) {
      const w = rawWords[i];
      if (!w || typeof w !== 'object') continue;

      const wordText = (w.word || w.text || '').toString().trim();
      const start = typeof w.start === 'number' ? w.start : parseFloat(w.start || '0');
      const end = typeof w.end === 'number' ? w.end : parseFloat(w.end || '0');
      const speaker = w.speaker ? w.speaker.toString() : undefined;

      if (currentWords.length === 0) {
        segStart = start;
        currentSpeaker = speaker;
      }

      currentWords.push(wordText);
      segEnd = end;

      // Split segments on sentence endings or speaker changes or max 12 words
      const isSentenceEnd = /[.!?]$/.test(wordText);
      const isSpeakerChange = speaker !== currentSpeaker;
      const isLongEnough = currentWords.length >= 10;

      if (isSentenceEnd || isSpeakerChange || isLongEnough || i === rawWords.length - 1) {
        segments.push({
          start: Math.round(segStart * 100) / 100,
          end: Math.round(segEnd * 100) / 100,
          text: currentWords.join(' '),
          speaker: currentSpeaker,
        });
        currentWords = [];
      }
    }

    return segments;
  }
}
