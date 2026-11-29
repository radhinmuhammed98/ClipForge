import { AIAnalysisRequest, AIAnalysisResult, DetectedMoment } from './aiTypes';
import { GeminiClient, DEFAULT_GEMINI_MODEL } from './geminiClient';
import { OpenRouterClient } from './openRouterClient';

export interface MomentDetectionServiceConfig {
  geminiApiKey?: string;
  geminiModel?: string;
  openRouterApiKey?: string;
  openRouterModel?: string;
  enableFallback?: boolean;
}

export class MomentDetectionService {
  private config: MomentDetectionServiceConfig;

  constructor(config: MomentDetectionServiceConfig = {}) {
    this.config = config;
  }

  /**
   * Primary entry point for AI Moment Discovery pipeline.
   * Transcribes (if needed), executes structured moment detection, and validates output.
   */
  public async analyzeVideo(
    request: AIAnalysisRequest
  ): Promise<AIAnalysisResult> {
    if (!request.transcript || request.transcript.segments.length === 0) {
      throw new Error(
        'A timestamped transcript is required for AI moment detection. Please provide audio/transcript data.'
      );
    }

    // 1. Attempt primary provider: Google Gemini
    if (this.config.geminiApiKey) {
      try {
        const gemini = new GeminiClient(
          this.config.geminiApiKey,
          this.config.geminiModel || DEFAULT_GEMINI_MODEL
        );
        return await gemini.analyzeTranscript(request);
      } catch (geminiErr) {
        console.warn('[ClipForge AI] Gemini analysis failed:', geminiErr);

        if (!this.config.enableFallback || !this.config.openRouterApiKey) {
          throw geminiErr;
        }

        console.info('[ClipForge AI] Engaging configured OpenRouter text fallback...');
      }
    }

    // 2. Secondary fallback: OpenRouter (if enabled and configured)
    if (this.config.openRouterApiKey) {
      const openRouter = new OpenRouterClient(
        this.config.openRouterApiKey,
        this.config.openRouterModel
      );
      return await openRouter.analyzeTranscript(request);
    }

    throw new Error(
      'No AI provider credentials configured. Please configure GEMINI_API_KEY in the cloud execution environment.'
    );
  }

  /**
   * Helper to format detected AI moments into Supabase `public.clips` table rows.
   */
  public static mapMomentsToClipRows(
    moments: DetectedMoment[],
    projectId: string,
    userId: string,
    _projectTitle: string,
    aspectRatio: string,
    captionPreset: string,
    storagePath?: string
  ) {
    return moments.map((m) => {
      const durationSeconds = Math.max(1, Math.round(m.end_time - m.start_time));
      return {
        project_id: projectId,
        user_id: userId,
        title: m.title,
        summary: m.hook,
        hook: m.hook,
        category: m.category,
        transcript_excerpt: m.transcript_excerpt,
        duration_seconds: durationSeconds,
        start_time: Math.round(m.start_time),
        end_time: Math.round(m.end_time),
        virality_score: m.virality_score,
        hook_reason: m.reason,
        aspect_ratio: aspectRatio,
        caption_preset: captionPreset,
        storage_path: storagePath || null,
        status: 'ready',
        analysis_metadata: {
          category: m.category,
          original_start: m.start_time,
          original_end: m.end_time,
        },
      };
    });
  }
}
