export type VideoSourceType = 'url' | 'upload';

export type AspectRatio = '9:16' | '1:1' | '16:9';

export type WorkflowType = 'auto_render' | 'review_first';

export type ProjectStatus =
  | 'draft'
  | 'pending_upload'
  | 'queued'
  | 'analyzing'
  | 'ready_for_review'
  | 'rendering'
  | 'completed'
  | 'failed';

export type UploadStatus = 'none' | 'uploading' | 'completed' | 'failed';

export type CaptionPresetId = 'hormozi' | 'hyper_glow' | 'minimalist' | 'karaoke_pop';

export interface CaptionPreset {
  id: CaptionPresetId;
  name: string;
  description: string;
  previewClass: string;
  highlightColor: string;
}

export interface VideoSource {
  type: VideoSourceType;
  url?: string;
  fileName?: string;
  fileSize?: number;
  fileType?: string;
  duration?: number;
  previewUrl?: string;
  thumbnailUrl?: string;
  storagePath?: string;
}

export interface ProjectDraft {
  title: string;
  source: VideoSource;
  outputRatio: AspectRatio;
  workflow: WorkflowType;
  captionPreset: CaptionPresetId;
  targetLength: 'auto' | 'under_30s' | '30_60s' | '60_90s';
  language: string;
}

export interface Project extends ProjectDraft {
  id: string;
  userId?: string;
  createdAt: string;
  updatedAt: string;
  status: ProjectStatus;
  uploadStatus?: UploadStatus;
  uploadProgress?: number;
  storagePath?: string;
  clipCount: number;
  sourceDurationSeconds?: number;
  error?: string;
  tags?: string[];
  transcript?: NormalizedTranscript;
}

export interface TranscriptSegment {
  start: number; // in seconds
  end: number;
  text: string;
  speaker?: string;
}

export interface NormalizedTranscript {
  language: string;
  segments: TranscriptSegment[];
  fullText?: string;
  durationSeconds?: number;
}

export type MomentCategory =
  | 'educational'
  | 'storytelling'
  | 'contrarian'
  | 'humour'
  | 'insight'
  | 'actionable'
  | 'general';

export interface DetectedMoment {
  start_time: number;
  end_time: number;
  title: string;
  hook: string;
  virality_score: number; // 0-100
  reason: string;
  category: MomentCategory;
  transcript_excerpt: string;
}

export interface AIAnalysisResult {
  analysis_version: string;
  language: string;
  video_duration: number;
  clips: DetectedMoment[];
  model_used: string;
  provider: 'gemini' | 'openrouter';
  tokens_used?: number;
}

export interface ClipItem {
  id: string;
  projectId: string;
  userId?: string;
  projectTitle: string;
  title: string;
  summary: string;
  hook?: string;
  category?: MomentCategory | string;
  transcriptExcerpt?: string;
  analysisMetadata?: Record<string, unknown>;
  durationSeconds: number;
  startTime: number;
  endTime: number;
  viralityScore: number; // 0-100
  hookReason: string;
  aspectRatio: AspectRatio;
  captionPreset: CaptionPresetId;
  storagePath?: string;
  thumbnailUrl: string;
  status: 'ready' | 'rendering' | 'exported' | 'failed';
  createdAt: string;
}

export interface WorkerJob {
  id: string;
  projectId: string;
  userId: string;
  jobType: 'transcribe' | 'ai_analysis' | 'ffmpeg_render' | 'export';
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';
  progress: number;
  workerNodeId?: string;
  payload: Record<string, unknown>;
  result?: Record<string, unknown>;
  errorMessage?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface DashboardStats {
  totalProjects: number;
  totalClipsGenerated: number;
  totalMinutesAnalyzed: number;
  estimatedHoursSaved: number;
  cloudWorkerStatus: 'healthy' | 'idle' | 'maintenance' | 'disconnected';
  totalStorageBytesUsed?: number;
}

export interface CloudWorkerMetrics {
  activeJobs: number;
  queueDepth: number;
  averageTurnaroundSeconds: number;
  gpuClusterRegion: string;
}

export interface UserProfile {
  id: string;
  email: string;
  fullName?: string;
  organization?: string;
  avatarUrl?: string;
  defaultAspectRatio: AspectRatio;
  defaultWorkflow: WorkflowType;
  defaultCaptionPreset: CaptionPresetId;
  defaultLanguage: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserSettings {
  userName: string;
  email: string;
  organization: string;
  defaultAspectRatio: AspectRatio;
  defaultWorkflow: WorkflowType;
  defaultCaptionPreset: CaptionPresetId;
  defaultLanguage: string;
  notificationOnComplete: boolean;
  cloudStorageTier: 'starter_r2' | 'pro_r2' | 'enterprise_r2' | 'supabase_standard';
}

export interface ByokKeyStatus {
  configured: boolean;
  provider: 'gemini';
  status: 'valid' | 'invalid' | 'revoked' | 'missing';
  maskedHint: string | null;
  keyVersion: number | null;
  lastValidatedAt: string | null;
  validationError: string | null;
}

export interface UserEntitlements {
  plan_tier: 'free' | 'pro' | 'enterprise';
  max_storage_bytes: number;
  max_upload_size_bytes: number;
  max_concurrent_jobs: number;
  max_ai_jobs_per_day: number;
  max_renders_per_day: number;
  max_render_duration_seconds: number;
}

export interface UserUsageCounters {
  period_start: string;
  uploaded_video_count: number;
  total_storage_bytes: number;
  ai_jobs_submitted_total: number;
  ai_jobs_submitted_today: number;
  ai_analyses_succeeded: number;
  rendered_clips_total: number;
  rendered_clips_today: number;
  total_rendered_duration_seconds: number;
  active_concurrent_jobs: number;
}

export interface WorkerHealthSummary {
  status: 'online' | 'unavailable' | 'unknown';
  aiOnline: boolean;
  renderOnline: boolean;
  lastHeartbeatAt: string | null;
}

export interface ByokAndUsageSummary {
  byok: ByokKeyStatus;
  entitlements: UserEntitlements;
  usage: UserUsageCounters;
  workers?: WorkerHealthSummary;
}
