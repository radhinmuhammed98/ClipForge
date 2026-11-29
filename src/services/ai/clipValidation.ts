import { DetectedMoment, MomentCategory, ClipValidationResult } from './aiTypes';

export const MIN_CLIP_DURATION_SECONDS = 15;
export const MAX_CLIP_DURATION_SECONDS = 95;
export const MAX_CLIPS_PER_PROJECT = 10;
export const DEFAULT_MAX_OVERLAP_RATIO = 0.4; // Reject if two clips overlap by > 40%

/**
 * Normalizes virality score to an integer between 0 and 100.
 * Virality score is a heuristic estimation of retention and opening punch.
 */
export function normalizeViralityScore(score: unknown): number {
  if (typeof score !== 'number' || isNaN(score)) {
    return 70; // safe default median score
  }
  const rounded = Math.round(score);
  return Math.max(0, Math.min(100, rounded));
}

/**
 * Resolves overlap between detected moments.
 * If two candidate clips overlap significantly, keeps the clip with the higher virality score.
 */
export function resolveOverlappingClips(
  clips: DetectedMoment[],
  maxOverlapRatio = DEFAULT_MAX_OVERLAP_RATIO
): DetectedMoment[] {
  if (clips.length <= 1) return clips;

  // Sort primarily by virality_score descending so high-performing clips have priority
  const sortedByScore = [...clips].sort((a, b) => b.virality_score - a.virality_score);
  const accepted: DetectedMoment[] = [];

  for (const candidate of sortedByScore) {
    let hasConflict = false;

    for (const existing of accepted) {
      // Calculate intersection [max(startA, startB), min(endA, endB)]
      const overlapStart = Math.max(candidate.start_time, existing.start_time);
      const overlapEnd = Math.min(candidate.end_time, existing.end_time);

      if (overlapEnd > overlapStart) {
        const overlapDuration = overlapEnd - overlapStart;
        const candidateDuration = candidate.end_time - candidate.start_time;
        const existingDuration = existing.end_time - existing.start_time;
        const minDuration = Math.min(candidateDuration, existingDuration);

        // Check if overlap exceeds the threshold
        if (minDuration > 0 && overlapDuration / minDuration > maxOverlapRatio) {
          hasConflict = true;
          break;
        }
      }
    }

    if (!hasConflict) {
      accepted.push(candidate);
    }
  }

  // Finally sort accepted clips chronologically by start_time
  return accepted.sort((a, b) => a.start_time - b.start_time);
}

/**
 * Validates a single clip moment candidate against video duration and rules.
 */
export function validateClipCandidate(
  clip: Partial<DetectedMoment>,
  videoDuration: number,
  targetLength?: 'auto' | 'under_30s' | '30_60s' | '60_90s'
): { isValid: boolean; error?: string; normalized?: DetectedMoment } {
  if (typeof clip.start_time !== 'number' || isNaN(clip.start_time)) {
    return { isValid: false, error: 'Clip missing valid numeric start_time' };
  }
  if (typeof clip.end_time !== 'number' || isNaN(clip.end_time)) {
    return { isValid: false, error: 'Clip missing valid numeric end_time' };
  }

  if (clip.start_time < 0) {
    return { isValid: false, error: `Invalid negative start_time: ${clip.start_time}` };
  }

  // Preserve up to 3 decimal places (millisecond precision for video cutting)
  const start = Math.max(0, Math.round(clip.start_time * 1000) / 1000);
  const end = Math.round(clip.end_time * 1000) / 1000;
  const duration = Math.round((end - start) * 1000) / 1000;

  if (start >= end) {
    return { isValid: false, error: `start_time (${start}s) must be strictly less than end_time (${end}s)` };
  }

  // Allow up to 2 seconds of buffer if video metadata duration is slightly off
  const maxAllowedEnd = videoDuration > 0 ? videoDuration + 2 : 7200;
  if (end > maxAllowedEnd) {
    return {
      isValid: false,
      error: `end_time (${end}s) exceeds actual video duration (${videoDuration}s)`,
    };
  }

  // Duration length checks
  if (duration < MIN_CLIP_DURATION_SECONDS) {
    return {
      isValid: false,
      error: `Clip duration (${duration}s) is below minimum allowed threshold (${MIN_CLIP_DURATION_SECONDS}s)`,
    };
  }

  let maxDuration = MAX_CLIP_DURATION_SECONDS;
  if (targetLength === 'under_30s') maxDuration = 35;
  if (targetLength === '30_60s') maxDuration = 65;
  if (targetLength === '60_90s') maxDuration = 95;

  if (duration > maxDuration) {
    return {
      isValid: false,
      error: `Clip duration (${duration}s) exceeds target limit for ${targetLength || 'standard'} (${maxDuration}s)`,
    };
  }

  const title = (clip.title || '').trim();
  if (!title) {
    return { isValid: false, error: 'Clip title cannot be empty' };
  }

  const hook = (clip.hook || title).trim();
  const reason = (clip.reason || 'High conversational engagement moment').trim();
  const transcriptExcerpt = (clip.transcript_excerpt || '').trim();

  const validCategories: MomentCategory[] = [
    'educational',
    'storytelling',
    'contrarian',
    'humour',
    'insight',
    'actionable',
    'general',
  ];
  const category: MomentCategory = validCategories.includes(clip.category as MomentCategory)
    ? (clip.category as MomentCategory)
    : 'insight';

  return {
    isValid: true,
    normalized: {
      start_time: start,
      end_time: end,
      title,
      hook,
      virality_score: normalizeViralityScore(clip.virality_score),
      reason,
      category,
      transcript_excerpt: transcriptExcerpt,
    },
  };
}

/**
 * Parses raw JSON string or object from Gemini / OpenRouter,
 * validates against schema, sanitizes fields, and resolves overlaps.
 */
export function parseAndValidateAIOutput(
  rawInput: unknown,
  videoDuration: number,
  targetLength?: 'auto' | 'under_30s' | '30_60s' | '60_90s'
): ClipValidationResult {
  const warnings: string[] = [];

  let parsed: any = rawInput;

  if (typeof rawInput === 'string') {
    try {
      // Remove any markdown code block fences if returned by model
      const cleaned = rawInput
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```$/i, '')
        .trim();
      parsed = JSON.parse(cleaned);
    } catch (err) {
      return {
        isValid: false,
        errors: [`Malformed JSON returned by AI model: ${(err as Error).message}`],
        warnings: [],
        validatedClips: [],
      };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      isValid: false,
      errors: ['AI response root is not a valid JSON object'],
      warnings: [],
      validatedClips: [],
    };
  }

  const rawClips = Array.isArray(parsed.clips) ? parsed.clips : [];
  if (rawClips.length === 0) {
    return {
      isValid: true,
      errors: [],
      warnings: ['AI model returned zero clip suggestions for this video transcript.'],
      validatedClips: [],
    };
  }

  const candidateClips: DetectedMoment[] = [];

  for (let i = 0; i < rawClips.length; i++) {
    const rawClip = rawClips[i];
    const validation = validateClipCandidate(rawClip, videoDuration, targetLength);
    if (validation.isValid && validation.normalized) {
      candidateClips.push(validation.normalized);
    } else if (validation.error) {
      warnings.push(`Clip #${i + 1} rejected: ${validation.error}`);
    }
  }

  if (candidateClips.length === 0) {
    return {
      isValid: false,
      errors: ['All candidate clips failed validation constraints.', ...warnings],
      warnings,
      validatedClips: [],
    };
  }

  // De-duplicate overlaps and enforce maximum clips per project
  const deOverlapped = resolveOverlappingClips(candidateClips);
  const finalClips = deOverlapped.slice(0, MAX_CLIPS_PER_PROJECT);

  return {
    isValid: true,
    errors: [],
    warnings,
    validatedClips: finalClips,
  };
}
