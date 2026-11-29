import {
  NormalizedTranscript,
  TranscriptSegment,
  DetectedMoment,
  AIAnalysisResult,
  MomentCategory,
  AspectRatio,
  WorkflowType,
  CaptionPresetId,
} from '../../types';

export type {
  NormalizedTranscript,
  TranscriptSegment,
  DetectedMoment,
  AIAnalysisResult,
  MomentCategory,
};

export interface AIAnalysisRequest {
  projectId: string;
  userId: string;
  videoDurationSeconds: number;
  outputRatio: AspectRatio;
  workflow: WorkflowType;
  captionPreset: CaptionPresetId;
  targetLength: 'auto' | 'under_30s' | '30_60s' | '60_90s';
  language?: string;
  storagePath?: string;
  videoUrl?: string;
  transcript?: NormalizedTranscript;
}

export interface AIModelConfig {
  primaryModel: string;
  fallbackModel?: string;
  temperature?: number;
  maxOutputTokens?: number;
  topP?: number;
}

export interface ClipValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  validatedClips: DetectedMoment[];
}
