import { Project, ProjectDraft, ClipItem, DashboardStats, UserSettings, AspectRatio, CaptionPresetId } from '../types';
import { actionLogger } from '../utils/actionLogger';
import {
  supabase,
  isSupabaseConfigured,
  STORAGE_BUCKET,
} from './supabase';
import { validateVideoFile, validateVideoFileSignature, DEFAULT_MAX_FILE_SIZE_BYTES } from './validation';
import { ByokService } from './byokService';

const STORAGE_PROJECTS_KEY = 'clipforge_projects_v2';
const STORAGE_SETTINGS_KEY = 'clipforge_user_settings_v2';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(id?: string | null): boolean {
  return typeof id === 'string' && UUID_REGEX.test(id);
}

async function extractEdgeFunctionError(error: any, fallback: string): Promise<string> {
  try {
    if (error?.context && typeof error.context.json === 'function') {
      const body = await error.context.json();
      if (body?.error) return String(body.error);
      if (body?.message) return String(body.message);
    }
  } catch {
    // ignore JSON parse failure on non-JSON responses
  }
  return error?.message || fallback;
}

const INITIAL_PROJECTS: Project[] = [
  {
    id: 'proj-001',
    title: 'The Future of AI Hardware & Edge Silicon',
    source: {
      type: 'url',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      duration: 3420,
      thumbnailUrl: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=800&auto=format&fit=crop&q=80',
    },
    outputRatio: '9:16',
    workflow: 'auto_render',
    captionPreset: 'hormozi',
    targetLength: '30_60s',
    language: 'English',
    status: 'completed',
    uploadStatus: 'none',
    uploadProgress: 100,
    clipCount: 5,
    sourceDurationSeconds: 3420,
    createdAt: new Date(Date.now() - 3600 * 1000 * 28).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1000 * 27).toISOString(),
    tags: ['Tech', 'Podcast', 'AI'],
  },
  {
    id: 'proj-002',
    title: 'Founder Secrets: Scaling from 0 to $10M ARR',
    source: {
      type: 'upload',
      fileName: 'founders_keynote_master_2026.mp4',
      fileSize: 842 * 1024 * 1024,
      fileType: 'video/mp4',
      duration: 2780,
      thumbnailUrl: 'https://images.unsplash.com/photo-1551836022-d5d88e9218df?w=800&auto=format&fit=crop&q=80',
      storagePath: 'raw-videos/demo-user/founders_keynote_master_2026.mp4',
    },
    outputRatio: '9:16',
    workflow: 'review_first',
    captionPreset: 'hyper_glow',
    targetLength: 'under_30s',
    language: 'English',
    status: 'ready_for_review',
    uploadStatus: 'completed',
    uploadProgress: 100,
    storagePath: 'raw-videos/demo-user/founders_keynote_master_2026.mp4',
    clipCount: 7,
    sourceDurationSeconds: 2780,
    createdAt: new Date(Date.now() - 3600 * 1000 * 5).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1000 * 4).toISOString(),
    tags: ['Business', 'Interview', 'SaaS'],
  },
  {
    id: 'proj-003',
    title: 'Full Product Teardown: Designing Viral UX',
    source: {
      type: 'url',
      url: 'https://vimeo.com/76979871',
      duration: 1850,
      thumbnailUrl: 'https://images.unsplash.com/photo-1542744094-3a31f272c490?w=800&auto=format&fit=crop&q=80',
    },
    outputRatio: '9:16',
    workflow: 'review_first',
    captionPreset: 'karaoke_pop',
    targetLength: '30_60s',
    language: 'English',
    status: 'queued',
    uploadStatus: 'none',
    uploadProgress: 100,
    clipCount: 0,
    sourceDurationSeconds: 1850,
    createdAt: new Date(Date.now() - 3600 * 1000 * 1).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1000 * 1).toISOString(),
    tags: ['Design', 'UX', 'Viral'],
  },
];

const INITIAL_CLIPS: ClipItem[] = [
  {
    id: 'clip-101',
    projectId: 'proj-001',
    projectTitle: 'The Future of AI Hardware & Edge Silicon',
    title: 'Why 90% of GPU clusters will be re-architected by 2028',
    summary: 'Strong controversial opening hook addressing hardware bottlenecks with high viral potential.',
    durationSeconds: 44,
    startTime: 240,
    endTime: 284,
    viralityScore: 97,
    hookReason: 'Contrarian statement with high authority figures cited in the first 3 seconds.',
    aspectRatio: '9:16',
    captionPreset: 'hormozi',
    thumbnailUrl: 'https://images.unsplash.com/photo-1518770660439-4636190af475?w=600&auto=format&fit=crop&q=80',
    status: 'ready',
    createdAt: new Date(Date.now() - 3600 * 1000 * 26).toISOString(),
  },
  {
    id: 'clip-102',
    projectId: 'proj-001',
    projectTitle: 'The Future of AI Hardware & Edge Silicon',
    title: 'The $0 to $1B Silicon Playbook Explained',
    summary: 'Actionable breakdown of capital efficiency in deep tech startups.',
    durationSeconds: 38,
    startTime: 712,
    endTime: 750,
    viralityScore: 94,
    hookReason: 'Clear numerical anchor and fast cadence matching TikTok/Reels retention spikes.',
    aspectRatio: '9:16',
    captionPreset: 'hormozi',
    thumbnailUrl: 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?w=600&auto=format&fit=crop&q=80',
    status: 'ready',
    createdAt: new Date(Date.now() - 3600 * 1000 * 25).toISOString(),
  },
  {
    id: 'clip-103',
    projectId: 'proj-002',
    projectTitle: 'Founder Secrets: Scaling from 0 to $10M ARR',
    title: 'The single hire that changed everything at $2M ARR',
    summary: 'Emotional story of hiring mistake and the breakthrough turnaround.',
    durationSeconds: 52,
    startTime: 1120,
    endTime: 1172,
    viralityScore: 91,
    hookReason: 'Vulnerability and suspense hook with clear payoff.',
    aspectRatio: '9:16',
    captionPreset: 'hyper_glow',
    thumbnailUrl: 'https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?w=600&auto=format&fit=crop&q=80',
    status: 'ready',
    createdAt: new Date(Date.now() - 3600 * 1000 * 4).toISOString(),
  },
  {
    id: 'clip-104',
    projectId: 'proj-002',
    projectTitle: 'Founder Secrets: Scaling from 0 to $10M ARR',
    title: 'Stop pricing per seat. Charge this way instead.',
    summary: 'Value metric monetization masterclass snippet.',
    durationSeconds: 29,
    startTime: 1450,
    endTime: 1479,
    viralityScore: 89,
    hookReason: 'Direct challenge to common practice, high comment debate probability.',
    aspectRatio: '9:16',
    captionPreset: 'hyper_glow',
    thumbnailUrl: 'https://images.unsplash.com/photo-1557804506-669a67965ba0?w=600&auto=format&fit=crop&q=80',
    status: 'ready',
    createdAt: new Date(Date.now() - 3600 * 1000 * 3).toISOString(),
  },
];

const DEFAULT_SETTINGS: UserSettings = {
  userName: 'Alex Vance',
  email: 'alex@creatorfoundry.io',
  organization: 'Creator Foundry Studio',
  defaultAspectRatio: '9:16',
  defaultWorkflow: 'review_first',
  defaultCaptionPreset: 'hormozi',
  defaultLanguage: 'English',
  notificationOnComplete: true,
  cloudStorageTier: 'supabase_standard',
};

// Interface for DB row returned by Supabase projects table
interface DbProjectRow {
  id: string;
  user_id: string;
  title: string;
  source_type: 'url' | 'upload';
  source_url?: string;
  storage_path?: string;
  file_name?: string;
  file_size?: number;
  file_type?: string;
  source_duration_seconds?: number;
  thumbnail_url?: string;
  output_ratio: '9:16' | '1:1' | '16:9';
  workflow: 'review_first' | 'auto_render';
  caption_preset: 'hormozi' | 'hyper_glow' | 'minimalist' | 'karaoke_pop';
  target_length: 'auto' | 'under_30s' | '30_60s' | '60_90s';
  language: string;
  status: Project['status'];
  upload_status: Project['uploadStatus'];
  upload_progress: number;
  clip_count: number;
  error?: string;
  tags?: string[];
  transcript?: any;
  created_at: string;
  updated_at: string;
}

export class ProjectService {
  /**
   * Upload video file to private Supabase Storage bucket via server-authorized quota reservation
   * and signed upload URL with byte-level progress tracking.
   */
  public static async uploadVideoFile(
    file: File,
    userId: string,
    projectId: string,
    onProgress?: (percent: number) => void,
    maxUploadSizeBytes: number = DEFAULT_MAX_FILE_SIZE_BYTES
  ): Promise<{ storagePath: string; error?: string }> {
    if (!isSupabaseConfigured()) {
      for (let p = 15; p <= 100; p += 25) {
        if (onProgress) onProgress(p);
        await new Promise((r) => setTimeout(r, 80));
      }
      return {
        storagePath: `raw-videos/${userId}/${projectId}/${file.name}`,
      };
    }

    if (!isValidUuid(userId)) {
      return {
        storagePath: '',
        error: 'Authentication required: Invalid or signed-out user session for cloud upload.',
      };
    }

    const fileCheck = validateVideoFile(file, maxUploadSizeBytes);
    if (!fileCheck.isValid) {
      return {
        storagePath: '',
        error: fileCheck.errorMessage || 'Invalid video file selected for upload.',
      };
    }

    const sigCheck = await validateVideoFileSignature(file, maxUploadSizeBytes);
    if (!sigCheck.isValid) {
      return {
        storagePath: '',
        error: sigCheck.errorMessage || 'File header does not match a valid video format.',
      };
    }

    const authz = await ByokService.authorizeUpload(projectId, file.name, file.size);
    if (!authz.allowed || !authz.signedUrl || !authz.storagePath) {
      return {
        storagePath: '',
        error: authz.error || 'Upload rejected by server storage quota.',
      };
    }

    const { signedUrl, storagePath } = authz;

    try {
      // Upload directly to the server-issued signed upload URL with real progress reporting
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const formData = new FormData();
        formData.append('cacheControl', '3600');
        formData.append('', file);

        xhr.upload.addEventListener('progress', (e) => {
          if (e.lengthComputable && onProgress) {
            const percent = Math.min(Math.round((e.loaded / e.total) * 100), 99);
            onProgress(percent);
          }
        });

        xhr.addEventListener('load', () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            if (onProgress) onProgress(99);
            resolve();
          } else {
            reject(new Error(`Storage upload failed with HTTP status ${xhr.status}: ${xhr.statusText}`));
          }
        });

        xhr.addEventListener('error', () => reject(new Error('Network error during video upload.')));
        xhr.addEventListener('abort', () => reject(new Error('Video upload was cancelled.')));

        xhr.open('PUT', signedUrl);
        xhr.setRequestHeader('x-upsert', 'true');
        xhr.send(formData);
      });

      const finalized = await ByokService.finalizeUpload(projectId, storagePath);
      if (!finalized.allowed) {
        return {
          storagePath: '',
          error: finalized.error || 'Uploaded video violated storage quota and was removed.',
        };
      }

      if (onProgress) onProgress(100);
      return { storagePath };
    } catch (err: unknown) {
      await supabase.storage.from(STORAGE_BUCKET).remove([storagePath]).catch(() => {});
      await ByokService.reconcileStorage().catch(() => {});
      console.error('[ClipForge Storage] Video upload failed:', err);
      return {
        storagePath: '',
        error: err instanceof Error ? err.message : 'Unknown storage upload error',
      };
    }
  }

  /**
   * Fetch projects from Supabase PostgreSQL (or localStorage if unconfigured)
   */
  public static async getProjects(userId?: string): Promise<Project[]> {
    if (isSupabaseConfigured()) {
      if (!userId) {
        return [];
      }
      try {
        const { data, error } = await supabase
          .from('projects')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        if (error) {
          console.warn('[ClipForge DB] Error loading projects from Supabase:', error.message);
          actionLogger.log('Database Sync', `Projects query error: ${error.message}`, 'error');
          return [];
        } else if (data) {
          return data.map((row: DbProjectRow) => ({
            id: row.id,
            userId: row.user_id,
            title: row.title,
            source: {
              type: row.source_type,
              url: row.source_url,
              fileName: row.file_name,
              fileSize: row.file_size,
              fileType: row.file_type,
              duration: row.source_duration_seconds,
              thumbnailUrl: row.thumbnail_url,
              storagePath: row.storage_path,
            },
            outputRatio: row.output_ratio,
            workflow: row.workflow,
            captionPreset: row.caption_preset,
            targetLength: row.target_length,
            language: row.language,
            status: row.status,
            uploadStatus: row.upload_status || 'none',
            uploadProgress: row.upload_progress ?? 100,
            storagePath: row.storage_path,
            clipCount: row.clip_count,
            sourceDurationSeconds: row.source_duration_seconds,
            error: row.error,
            tags: row.tags || [],
            transcript: row.transcript,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          }));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unexpected error loading projects';
        console.error('[ClipForge DB] Unexpected error during getProjects:', err);
        actionLogger.log('Database Sync', msg, 'error');
        return [];
      }
    }

    // LocalStorage fallback
    const raw = localStorage.getItem(STORAGE_PROJECTS_KEY);
    if (!raw) {
      localStorage.setItem(STORAGE_PROJECTS_KEY, JSON.stringify(INITIAL_PROJECTS));
      return INITIAL_PROJECTS;
    }
    try {
      return JSON.parse(raw);
    } catch {
      return INITIAL_PROJECTS;
    }
  }

  /**
   * Create a new project with cloud database persistence and optional storage upload
   */
  public static async createProject(
    draft: ProjectDraft,
    rawFile?: File,
    userId?: string,
    onUploadProgress?: (percent: number) => void,
    maxUploadSizeBytes: number = DEFAULT_MAX_FILE_SIZE_BYTES
  ): Promise<Project> {
    const projectId = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `proj-${Date.now()}`;

    let storagePath: string | undefined = undefined;
    let uploadStatus: Project['uploadStatus'] = 'none';
    let uploadProgress = 0;

    // 1. If file upload source, perform cloud upload
    if (draft.source.type === 'upload' && rawFile) {
      if (isSupabaseConfigured() && (!userId || !isValidUuid(userId))) {
        throw new Error('Authentication required: Sign in before uploading videos to cloud storage.');
      }

      uploadStatus = 'uploading';
      if (onUploadProgress) onUploadProgress(5);

      const targetUserId = userId || '00000000-0000-0000-0000-000000000000';
      const uploadRes = await this.uploadVideoFile(
        rawFile,
        targetUserId,
        projectId,
        onUploadProgress,
        maxUploadSizeBytes
      );

      if (uploadRes.error) {
        uploadStatus = 'failed';
        uploadProgress = 0;
        throw new Error(uploadRes.error);
      } else {
        storagePath = uploadRes.storagePath;
        uploadStatus = 'completed';
        uploadProgress = 100;
      }
    }

    const newProject: Project = {
      ...draft,
      id: projectId,
      userId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'queued',
      uploadStatus,
      uploadProgress,
      storagePath,
      clipCount: 0,
      sourceDurationSeconds: draft.source.duration || (draft.source.type === 'url' ? 1200 : 900),
      tags: ['New Project', draft.outputRatio],
      source: {
        ...draft.source,
        storagePath,
      },
    };

    // 2. Persist to Supabase PostgreSQL if configured and authenticated
    if (isSupabaseConfigured() && userId) {
      const { error: insertErr } = await supabase.from('projects').insert({
        id: projectId,
        user_id: userId,
        title: newProject.title,
        source_type: draft.source.type,
        source_url: draft.source.url || null,
        storage_path: storagePath || null,
        file_name: draft.source.fileName || null,
        file_size: draft.source.fileSize || null,
        file_type: draft.source.fileType || null,
        source_duration_seconds: newProject.sourceDurationSeconds,
        thumbnail_url: draft.source.thumbnailUrl || null,
        output_ratio: draft.outputRatio,
        workflow: draft.workflow,
        caption_preset: draft.captionPreset,
        target_length: draft.targetLength,
        language: draft.language,
        status: newProject.status,
        upload_status: uploadStatus,
        upload_progress: uploadProgress,
        clip_count: 0,
        tags: newProject.tags,
      });

      if (insertErr) {
        if (storagePath && !storagePath.startsWith('external-url://')) {
          await supabase.storage.from(STORAGE_BUCKET).remove([storagePath]).catch(() => {});
          await ByokService.reconcileStorage().catch(() => {});
        }
        console.warn('[ClipForge DB] Failed to insert project into Supabase:', insertErr.message);
        throw new Error(`Database record creation failed: ${insertErr.message}`);
      }
    }

    // 3. Sync to localStorage for offline/pre-login consistency
    if (!userId || !isSupabaseConfigured()) {
      const cachedProjects = await this.getProjects();
      const updated = [newProject, ...cachedProjects.filter((p) => p.id !== projectId)];
      localStorage.setItem(STORAGE_PROJECTS_KEY, JSON.stringify(updated));
    }

    return newProject;
  }

  /**
   * Delete project and remove associated files from storage
   */
  public static async deleteProject(id: string, storagePath?: string, userId?: string): Promise<void> {
    if (isSupabaseConfigured() && userId && isValidUuid(id)) {
      try {
        // Gather exported rendered clip paths before cascading delete
        const { data: projectClips } = await supabase
          .from('clips')
          .select('storage_path, status')
          .eq('project_id', id)
          .eq('user_id', userId);

        const renderedPathsToDelete = (projectClips || [])
          .filter((c: any) => c?.status === 'exported' && typeof c?.storage_path === 'string' && c.storage_path.startsWith(`${userId}/`))
          .map((c: any) => c.storage_path);

        await supabase.from('projects').delete().eq('id', id).eq('user_id', userId);

        if (storagePath && !storagePath.startsWith('external-url://') && storagePath.startsWith(`${userId}/`)) {
          await supabase.storage.from(STORAGE_BUCKET).remove([storagePath]);
        }

        if (renderedPathsToDelete.length > 0) {
          await supabase.storage.from('rendered-clips').remove(renderedPathsToDelete);
        }

        await ByokService.reconcileStorage().catch(() => {});
      } catch (err) {
        console.error('[ClipForge DB] Error deleting project from Supabase:', err);
      }
    }

    const raw = localStorage.getItem(STORAGE_PROJECTS_KEY);
    if (raw) {
      try {
        const cachedProjects: Project[] = JSON.parse(raw);
        const filtered = cachedProjects.filter((p) => p.id !== id);
        localStorage.setItem(STORAGE_PROJECTS_KEY, JSON.stringify(filtered));
      } catch {
        // ignore invalid localStorage cache
      }
    }
  }

  /**
   * Fetch clips
   */
  public static async getClips(userId?: string): Promise<ClipItem[]> {
    if (isSupabaseConfigured()) {
      if (!userId) {
        return [];
      }
      try {
        const { data, error } = await supabase
          .from('clips')
          .select('*, projects(title)')
          .eq('user_id', userId)
          .order('virality_score', { ascending: false });

        if (error) {
          console.warn('[ClipForge DB] Failed to fetch clips from Supabase:', error.message);
          actionLogger.log('Database Sync', `Clips query error: ${error.message}`, 'error');
          return [];
        }
        if (data) {
          return data.map((c: any) => ({
            id: c.id,
            projectId: c.project_id,
            userId: c.user_id,
            projectTitle: c.projects?.title || 'Video Project',
            title: c.title,
            summary: c.summary || '',
            hook: c.hook || c.summary || c.title,
            category: c.category || 'insight',
            transcriptExcerpt: c.transcript_excerpt || '',
            analysisMetadata: c.analysis_metadata || {},
            durationSeconds: Number(c.duration_seconds || 0),
            startTime: Number(c.start_time || 0),
            endTime: Number(c.end_time || 0),
            viralityScore: Number(c.virality_score || 70),
            hookReason: c.hook_reason || '',
            aspectRatio: c.aspect_ratio,
            captionPreset: c.caption_preset,
            storagePath: c.storage_path,
            thumbnailUrl: c.thumbnail_url || 'https://images.unsplash.com/photo-1518770660439-4636190af475?w=600&auto=format&fit=crop&q=80',
            status: c.status,
            createdAt: c.created_at,
          }));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unexpected error loading clips';
        console.warn('[ClipForge DB] Failed to fetch clips from Supabase:', err);
        actionLogger.log('Database Sync', msg, 'error');
        return [];
      }
    }

    return INITIAL_CLIPS;
  }

  /**
   * Triggers cloud AI video transcription and moment discovery pipeline
   */
  public static async triggerAIAnalysis(
    projectId: string,
    userId?: string
  ): Promise<{ success: boolean; jobId?: string; message: string; clipsCount?: number; status?: string }> {
    if (!isSupabaseConfigured() || !userId) {
      return {
        success: false,
        message: 'Supabase connection and authenticated user required to trigger cloud AI analysis.',
      };
    }

    if (!isValidUuid(projectId)) {
      return {
        success: false,
        message: 'Demo project cannot run cloud AI discovery. Create a new project while signed in.',
      };
    }

    try {
      // 1. Ensure project exists in PostgreSQL (auto-sync from localStorage if created pre-login)
      const { data: existingProject } = await supabase
        .from('projects')
        .select('id, user_id')
        .eq('id', projectId)
        .maybeSingle();

      if (!existingProject) {
        const raw = localStorage.getItem(STORAGE_PROJECTS_KEY);
        const cachedProjects: Project[] = raw ? JSON.parse(raw) : [];
        const localProj = cachedProjects.find((p) => p.id === projectId);
        if (localProj) {
          const { error: upsertErr } = await supabase
            .from('projects')
            .upsert({
              id: localProj.id,
              user_id: userId,
              title: localProj.title,
              source_type: localProj.source?.type || 'url',
              source_url: localProj.source?.url || null,
              storage_path: localProj.storagePath || localProj.source?.storagePath || null,
              file_name: localProj.source?.fileName || null,
              file_size: localProj.source?.fileSize || null,
              file_type: localProj.source?.fileType || null,
              source_duration_seconds: localProj.sourceDurationSeconds || 300,
              thumbnail_url: localProj.source?.thumbnailUrl || null,
              output_ratio: localProj.outputRatio || '9:16',
              workflow: localProj.workflow || 'auto_render',
              caption_preset: localProj.captionPreset || 'hormozi',
              target_length: localProj.targetLength || '30_60s',
              language: localProj.language || 'English',
              status: 'queued',
              upload_status: localProj.uploadStatus || 'none',
              tags: localProj.tags || ['New Project'],
            });

          if (upsertErr) {
            return {
              success: false,
              message: `Failed to register project in database: ${upsertErr.message}`,
            };
          }
        }
      }

      // 2. Dispatch request to serverless cloud dispatcher (Edge Function)
      const { data, error } = await supabase.functions.invoke('process-video-ai', {
        body: { projectId },
      });

      if (error) {
        const msg = await extractEdgeFunctionError(error, error.message || 'Failed to invoke AI discovery Edge Function.');
        actionLogger.log('AI Discovery', `Edge Function error for project ${projectId}: ${msg}`, 'error');
        return {
          success: false,
          message: msg,
        };
      }

      actionLogger.log('AI Discovery', `Enqueued project ${projectId} (jobId: ${data?.jobId || 'n/a'})`, 'success');
      return {
        success: true,
        jobId: data?.jobId,
        status: data?.status || 'queued',
        message: data?.message || 'Video enqueued for cloud AI analysis.',
        clipsCount: data?.clipsCount,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown AI pipeline error';
      console.error('[ClipForge AI] triggerAIAnalysis error:', err);
      return { success: false, message: msg };
    }
  }

  /**
   * Fetch live AI discovery status and progress for a specific project
   */
  public static async getProjectAIProgress(projectId: string): Promise<{
    projectStatus?: string;
    clipCount: number;
    projectError?: string | null;
    jobStatus?: string;
    jobProgress?: number;
    jobError?: string | null;
  } | null> {
    if (!isSupabaseConfigured() || !isValidUuid(projectId)) return null;

    try {
      const [{ data: proj }, { data: jobs }] = await Promise.all([
        supabase
          .from('projects')
          .select('clip_count, status, error')
          .eq('id', projectId)
          .maybeSingle(),
        supabase
          .from('worker_jobs')
          .select('status, progress, error_message')
          .eq('project_id', projectId)
          .eq('job_type', 'ai_analysis')
          .order('created_at', { ascending: false })
          .limit(1),
      ]);

      const latestJob = jobs?.[0];
      if (!proj && !latestJob) return null;

      return {
        projectStatus: proj?.status,
        clipCount: proj?.clip_count ?? 0,
        projectError: proj?.error,
        jobStatus: latestJob?.status,
        jobProgress: latestJob?.progress ?? 0,
        jobError: latestJob?.error_message,
      };
    } catch {
      return null;
    }
  }

  /**
   * Triggers cloud FFmpeg rendering for a specific clip
   */
  public static async triggerClipRender(
    clipId: string,
    options: {
      outputRatio?: AspectRatio;
      captionPreset?: CaptionPresetId;
      cropMode?: 'center_crop' | 'blur_padding';
    } = {}
  ): Promise<{ success: boolean; jobId?: string; status?: string; message: string }> {
    if (!isSupabaseConfigured()) {
      return {
        success: false,
        message: 'Supabase configuration required to trigger cloud rendering.',
      };
    }

    if (!isValidUuid(clipId)) {
      return {
        success: false,
        message: 'Demo clip cannot be rendered in cloud. Create a project and upload an MP4 video to render.',
      };
    }

    try {
      const { data, error } = await supabase.functions.invoke('render-clip', {
        body: {
          clipId,
          outputRatio: options.outputRatio || '9:16',
          captionPreset: options.captionPreset || 'hormozi',
          cropMode: options.cropMode || 'center_crop',
        },
      });

      if (error) {
        const msg = await extractEdgeFunctionError(error, error.message || 'Failed to invoke render-clip Edge Function.');
        actionLogger.log('FFmpeg Render', `Dispatch failed for clip ${clipId}: ${msg}`, 'error');
        return {
          success: false,
          message: msg,
        };
      }

      actionLogger.log('FFmpeg Render', `Queued clip ${clipId} (${options.outputRatio || '9:16'}, ${options.captionPreset || 'hormozi'})`, 'success');
      return {
        success: true,
        jobId: data?.jobId,
        status: data?.status || 'queued',
        message: data?.message || 'Clip queued for cloud rendering.',
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown render dispatch error';
      return { success: false, message: msg };
    }
  }

  /**
   * Fetch active render job progress for a specific clip
   */
  public static async getClipRenderProgress(
    clipId: string
  ): Promise<{ status: string; progress: number; errorMessage?: string; storagePath?: string } | null> {
    if (!isSupabaseConfigured() || !isValidUuid(clipId)) return null;

    try {
      const { data, error } = await supabase
        .from('worker_jobs')
        .select('status, progress, error_message, payload, result')
        .eq('job_type', 'ffmpeg_render')
        .contains('payload', { clip_id: clipId })
        .order('created_at', { ascending: false })
        .limit(1);

      if (error || !data || data.length === 0) return null;

      const matchingJob = data[0];
      const storagePath =
        (matchingJob.result as any)?.rendered_storage_path || undefined;

      return {
        status: matchingJob.status,
        progress: matchingJob.progress || 0,
        errorMessage: matchingJob.error_message || undefined,
        storagePath,
      };
    } catch {
      return null;
    }
  }

  /**
   * Generates secure signed URL for a rendered video in private storage
   */
  public static async getRenderedClipSignedUrl(
    storagePath: string,
    expiresInSeconds: number = 3600,
    downloadFilename?: string
  ): Promise<{ signedUrl?: string; error?: string }> {
    if (
      !isSupabaseConfigured() ||
      !storagePath ||
      storagePath.includes('..') ||
      storagePath.includes('\\') ||
      storagePath.startsWith('/')
    ) {
      return { error: 'Invalid storage path or unconfigured Supabase client' };
    }

    try {
      const options = downloadFilename ? { download: downloadFilename } : undefined;
      const { data, error } = await supabase
        .storage
        .from('rendered-clips')
        .createSignedUrl(storagePath, expiresInSeconds, options);

      if (error || !data?.signedUrl) {
        return { error: error?.message || 'Failed to generate signed URL' };
      }

      return { signedUrl: data.signedUrl };
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : 'Unknown storage URL error' };
    }
  }

  /**
   * Generates secure signed URL for a raw uploaded source video in private storage (pre-render preview)
   */
  public static async getRawVideoPreviewUrl(
    projectId: string,
    clipStoragePath?: string,
    expiresInSeconds: number = 3600
  ): Promise<{ signedUrl?: string; storagePath?: string; error?: string }> {
    if (!isSupabaseConfigured()) {
      return { error: 'Supabase not configured' };
    }

    try {
      let targetPath = clipStoragePath;
      if ((!targetPath || !targetPath.includes('/')) && isValidUuid(projectId)) {
        const { data: proj } = await supabase
          .from('projects')
          .select('storage_path')
          .eq('id', projectId)
          .maybeSingle();
        targetPath = proj?.storage_path || undefined;
      }

      if (!targetPath || targetPath.startsWith('external-url://')) {
        return { error: 'YouTube stream source — click Render Video (FFmpeg) to generate a playable MP4.' };
      }

      const { data, error } = await supabase
        .storage
        .from(STORAGE_BUCKET)
        .createSignedUrl(targetPath, expiresInSeconds);

      if (error || !data?.signedUrl) {
        return { error: error?.message || 'Failed to generate source video preview URL' };
      }

      return { signedUrl: data.signedUrl, storagePath: targetPath };
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : 'Unknown preview URL error' };
    }
  }

  /**
   * Update clip title, hook, trim bounds, or style presets during review
   */
  public static async updateClip(
    clipId: string,
    updates: {
      title?: string;
      hook?: string;
      summary?: string;
      startTime?: number;
      endTime?: number;
      aspectRatio?: AspectRatio;
      captionPreset?: CaptionPresetId;
    }
  ): Promise<{ success: boolean; message: string }> {
    if (!isSupabaseConfigured() || !isValidUuid(clipId)) {
      actionLogger.log('Review Edit', `Saved local preview changes for demo clip ${clipId}`, 'info');
      return { success: true, message: 'Preview changes applied locally (sign in with a cloud clip to persist).' };
    }

    try {
      const payload: Record<string, any> = {};
      if (updates.title !== undefined) payload.title = updates.title.trim();
      if (updates.hook !== undefined) {
        payload.hook = updates.hook.trim();
        payload.summary = updates.hook.trim();
        payload.transcript_excerpt = updates.hook.trim();
      }
      if (updates.summary !== undefined) payload.summary = updates.summary.trim();
      if (updates.startTime !== undefined && updates.endTime !== undefined) {
        const start = Math.max(0, Number(updates.startTime));
        const end = Math.max(start + 1, Number(updates.endTime));
        payload.start_time = Number(start.toFixed(3));
        payload.end_time = Number(end.toFixed(3));
        payload.duration_seconds = Number((end - start).toFixed(3));
      }
      if (updates.aspectRatio !== undefined) payload.aspect_ratio = updates.aspectRatio;
      if (updates.captionPreset !== undefined) payload.caption_preset = updates.captionPreset;

      const { error } = await supabase.from('clips').update(payload).eq('id', clipId);
      if (error) {
        actionLogger.log('Review Edit', `Failed to update clip ${clipId}: ${error.message}`, 'error');
        return { success: false, message: error.message };
      }

      actionLogger.log('Review Edit', `Saved clip edits for ${clipId}`, 'success');
      return { success: true, message: 'Clip review edits saved to database.' };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update clip';
      actionLogger.log('Review Edit', msg, 'error');
      return { success: false, message: msg };
    }
  }

  /**
   * Delete a clip during review
   */
  public static async deleteClip(clipId: string): Promise<{ success: boolean; message: string }> {
    if (!isSupabaseConfigured() || !isValidUuid(clipId)) {
      return { success: false, message: 'Demo clips cannot be deleted from database.' };
    }

    try {
      const { data: clipRow } = await supabase
        .from('clips')
        .select('storage_path, status, user_id')
        .eq('id', clipId)
        .maybeSingle();

      const { error } = await supabase.from('clips').delete().eq('id', clipId);
      if (error) {
        actionLogger.log('Clip Delete', `Failed to delete clip ${clipId}: ${error.message}`, 'error');
        return { success: false, message: error.message };
      }

      if (
        clipRow?.status === 'exported' &&
        typeof clipRow?.storage_path === 'string' &&
        clipRow.user_id &&
        clipRow.storage_path.startsWith(`${clipRow.user_id}/`)
      ) {
        await supabase.storage.from('rendered-clips').remove([clipRow.storage_path]).catch(() => {});
      }

      await ByokService.reconcileStorage().catch(() => {});

      actionLogger.log('Clip Delete', `Removed clip ${clipId}`, 'success');
      return { success: true, message: 'Clip deleted.' };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to delete clip';
      return { success: false, message: msg };
    }
  }

  /**
   * Calculate dashboard statistics
   */
  public static getDashboardStats(projects: Project[], clips: ClipItem[]): DashboardStats {
    const totalClips = clips.length;
    const totalMinutes = Math.round(
      projects.reduce((acc, p) => acc + (p.sourceDurationSeconds || 1200), 0) / 60
    );

    const totalStorageBytes = projects.reduce(
      (acc, p) => acc + (p.source.fileSize || 0),
      0
    );

    return {
      totalProjects: projects.length,
      totalClipsGenerated: totalClips,
      totalMinutesAnalyzed: totalMinutes,
      estimatedHoursSaved: Math.round(totalClips * 1.5 + totalMinutes / 30),
      cloudWorkerStatus: isSupabaseConfigured() ? 'idle' : 'disconnected',
      totalStorageBytesUsed: totalStorageBytes,
    };
  }

  public static getSettings(): UserSettings {
    const raw = localStorage.getItem(STORAGE_SETTINGS_KEY);
    if (!raw) {
      localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(DEFAULT_SETTINGS));
      return DEFAULT_SETTINGS;
    }
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch {
      return DEFAULT_SETTINGS;
    }
  }

  public static saveSettings(settings: Partial<UserSettings>): UserSettings {
    const current = this.getSettings();
    const updated = { ...current, ...settings };
    localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(updated));
    return updated;
  }
}
