import React, { useState } from 'react';
import { ProjectDraft, Project, ByokAndUsageSummary } from '../types';
import { VideoSourceInput } from '../components/project/VideoSourceInput';
import { AspectRatioSelector } from '../components/project/AspectRatioSelector';
import { WorkflowSelector } from '../components/project/WorkflowSelector';
import { CaptionStyleSelector } from '../components/project/CaptionStyleSelector';
import { Input } from '../components/common/Input';
import { Select } from '../components/common/Select';
import { Button } from '../components/common/Button';
import { Modal } from '../components/common/Modal';
import { ProgressBar } from '../components/common/ProgressBar';
import { ProjectService } from '../services/projectService';
import { DEFAULT_MAX_FILE_SIZE_BYTES, validateVideoUrl } from '../services/validation';
import { useAuth } from '../contexts/AuthContext';
import { AuthModal } from '../components/auth/AuthModal';
import { actionLogger } from '../utils/actionLogger';
import {
  ArrowRight,
  ShieldCheck,
  CheckCircle2,
  UploadCloud,
  AlertCircle,
  HardDrive,
  Database,
  Lock,
  Key,
} from 'lucide-react';

export interface NewProjectPageProps {
  byokSummary?: ByokAndUsageSummary | null;
  onProjectCreated: (project: Project) => void;
  onNavigate: (path: string) => void;
}

export const NewProjectPage: React.FC<NewProjectPageProps> = ({
  byokSummary,
  onProjectCreated,
  onNavigate,
}) => {
  const { user, isConfigured } = useAuth();
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);

  const [draft, setDraft] = useState<ProjectDraft>({
    title: '',
    source: {
      type: 'url',
      url: '',
    },
    outputRatio: '9:16',
    workflow: 'review_first',
    captionPreset: 'hormozi',
    targetLength: '30_60s',
    language: 'English',
  });

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [errors, setErrors] = useState<{
    title?: string;
    source?: string;
  }>({});

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dispatchNotice, setDispatchNotice] = useState<string | null>(null);
  const [createdProject, setCreatedProject] = useState<Project | null>(null);

  const maxUploadSizeBytes =
    byokSummary?.entitlements?.max_upload_size_bytes || DEFAULT_MAX_FILE_SIZE_BYTES;

  const validateForm = (): boolean => {
    const newErrors: { title?: string; source?: string } = {};

    if (!draft.title.trim()) {
      newErrors.title = 'Please provide a project name.';
    }

    if (draft.source.type === 'url') {
      if (!draft.source.url?.trim()) {
        newErrors.source = 'Please provide a YouTube video URL.';
      } else {
        const urlCheck = validateVideoUrl(draft.source.url);
        if (!urlCheck.isValid) {
          newErrors.source = urlCheck.errorMessage || 'Please provide a valid HTTPS YouTube URL.';
        }
      }
    } else {
      if (!draft.source.fileName || !selectedFile) {
        newErrors.source = 'Please select a valid video file to upload.';
      }
    }

    setErrors(newErrors);
    if (Object.keys(newErrors).length > 0) {
      setUploadError(newErrors.title || newErrors.source || 'Please check required project details above.');
      return false;
    }
    return true;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!validateForm()) return;

    setIsSubmitting(true);
    setUploadProgress(0);
    setUploadError(null);
    setDispatchNotice(null);

    try {
      const newProj = await ProjectService.createProject(
        draft,
        selectedFile || undefined,
        user?.id,
        (percent) => setUploadProgress(percent),
        maxUploadSizeBytes
      );

      actionLogger.log(
        'Stage Project',
        `Created "${newProj.title}" (${draft.source.type}, ${user?.id ? 'Supabase cloud' : 'local sandbox'})`,
        'success'
      );

      // Automatically dispatch cloud AI discovery job when authenticated
      if (isConfigured && user?.id) {
        const dispatchRes = await ProjectService.triggerAIAnalysis(newProj.id, user.id);
        if (!dispatchRes.success) {
          setDispatchNotice(dispatchRes.message);
        }
      }

      setCreatedProject(newProj);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create and upload project.';
      console.error('Failed to create project:', err);
      actionLogger.log('Stage Project', `Failed: ${msg}`, 'error');
      setUploadError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-8 pb-16">
      {/* Page Header */}
      <div className="space-y-1.5 border-b border-charcoal-800 pb-5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-mono uppercase bg-brand-500/20 text-brand-300 px-2 py-0.5 rounded font-semibold border border-brand-500/30">
            Step 1 of 1: Configuration
          </span>
          <span className="text-xs text-charcoal-400">
            • {isConfigured ? 'Connected to Supabase PostgreSQL & Storage' : 'Local Sandbox Mode'}
          </span>
        </div>
        <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
          New Video Clipping Project
        </h1>
        <p className="text-xs sm:text-sm text-charcoal-400">
          Set up video source, formatting parameters, and AI discovery preferences. Cloud workers will handle encoding.
        </p>
      </div>

      <form onSubmit={handleSubmit} noValidate className="space-y-8">
        {isConfigured && user && byokSummary && (!byokSummary.byok.configured || byokSummary.byok.status !== 'valid') && (
          <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <Key className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-semibold text-white">Gemini BYOK Key Required for AI Analysis</p>
                <p className="text-[11px] text-amber-200/80">
                  You can stage your video now, but AI clip discovery requires your own validated Google Gemini API key.
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => onNavigate('settings')}
              className="shrink-0"
            >
              Add Key in Settings
            </Button>
          </div>
        )}

        {/* Section 1: Project Details */}
        <div className="p-6 bg-charcoal-900 border border-charcoal-800 rounded-2xl space-y-4">
          <h3 className="text-sm font-bold text-white uppercase tracking-wider font-mono text-brand-400">
            01 • Project Identification
          </h3>
          <Input
            label="Project Name"
            placeholder="e.g. Lex Fridman AI Podcast #412 Highlights"
            value={draft.title}
            onChange={(e) => {
              setDraft((prev) => ({ ...prev, title: e.target.value }));
              if (errors.title) setErrors((prev) => ({ ...prev, title: undefined }));
              if (uploadError) setUploadError(null);
            }}
            error={errors.title}
            helperText="Used to identify generated shorts in your library and export metadata"
          />
        </div>

        {/* Section 2: Video Source Input */}
        <div className="p-6 bg-charcoal-900 border border-charcoal-800 rounded-2xl space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white uppercase tracking-wider font-mono text-brand-400">
              02 • Source Video
            </h3>
            <span className="text-xs text-charcoal-400 font-mono">
              Direct to Cloud Storage
            </span>
          </div>
          <VideoSourceInput
            source={draft.source}
            maxUploadSizeBytes={maxUploadSizeBytes}
            onChange={(source, file) => {
              if (file !== undefined) {
                setSelectedFile(file);
              }
              setDraft((prev) => ({
                ...prev,
                source,
                title: !prev.title && source.fileName
                  ? source.fileName.replace(/\.[^/.]+$/, '').replace(/[_-]/g, ' ')
                  : prev.title,
              }));
              if (errors.source) setErrors((prev) => ({ ...prev, source: undefined }));
              if (uploadError) setUploadError(null);
            }}
            error={errors.source}
          />

          {draft.source.type === 'upload' && isConfigured && !user && (
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Lock className="w-4 h-4 text-amber-400 shrink-0" />
                <span>Sign in required to upload video files directly to private cloud storage.</span>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setIsAuthModalOpen(true)}
                className="shrink-0 text-xs"
              >
                Sign In
              </Button>
            </div>
          )}
        </div>

        {/* Section 3: Aspect Ratio */}
        <div className="p-6 bg-charcoal-900 border border-charcoal-800 rounded-2xl space-y-4">
          <h3 className="text-sm font-bold text-white uppercase tracking-wider font-mono text-brand-400">
            03 • Format & Cropping
          </h3>
          <AspectRatioSelector
            value={draft.outputRatio}
            onChange={(outputRatio) => setDraft({ ...draft, outputRatio })}
          />
        </div>

        {/* Section 4: Workflow */}
        <div className="p-6 bg-charcoal-900 border border-charcoal-800 rounded-2xl space-y-4">
          <h3 className="text-sm font-bold text-white uppercase tracking-wider font-mono text-brand-400">
            04 • Cloud Workflow
          </h3>
          <WorkflowSelector
            value={draft.workflow}
            onChange={(workflow) => setDraft({ ...draft, workflow })}
          />
        </div>

        {/* Section 5: Caption Presets & AI Options */}
        <div className="p-6 bg-charcoal-900 border border-charcoal-800 rounded-2xl space-y-5">
          <h3 className="text-sm font-bold text-white uppercase tracking-wider font-mono text-brand-400">
            05 • Captions & Duration Tuning
          </h3>

          <CaptionStyleSelector
            value={draft.captionPreset}
            onChange={(captionPreset) => setDraft({ ...draft, captionPreset })}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-charcoal-800">
            <Select
              label="Target Clip Duration"
              value={draft.targetLength}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  targetLength: e.target.value as ProjectDraft['targetLength'],
                })
              }
            >
              <option value="auto">Auto (AI finds natural conversational bounds)</option>
              <option value="under_30s">Under 30 Seconds (Fast hook / high retention)</option>
              <option value="30_60s">30 to 60 Seconds (Standard TikTok / Shorts length)</option>
              <option value="60_90s">60 to 90 Seconds (Deep explanation format)</option>
            </Select>

            <Select
              label="Spoken Audio Language"
              value={draft.language}
              onChange={(e) => setDraft({ ...draft, language: e.target.value })}
            >
              <option value="English">English (Auto-punctuation & capitalization)</option>
              <option value="Spanish">Spanish (Español)</option>
              <option value="French">French (Français)</option>
              <option value="German">German (Deutsch)</option>
              <option value="Portuguese">Portuguese (Português)</option>
              <option value="Japanese">Japanese (日本語)</option>
              <option value="Hindi">Hindi (हिन्दी)</option>
            </Select>
          </div>
        </div>

        {/* Upload Progress Indicator during submission */}
        {isSubmitting && draft.source.type === 'upload' && (
          <div className="p-4 rounded-xl bg-charcoal-900 border border-brand-500/40 shadow-glow-sm space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="flex items-center gap-2 text-brand-300 font-medium">
                <UploadCloud className="w-4 h-4 text-brand-400 animate-bounce" />
                <span>Uploading Video to Cloud Storage...</span>
              </span>
              <span className="font-mono text-white font-bold">{uploadProgress}%</span>
            </div>
            <ProgressBar value={uploadProgress} size="md" variant="brand" />
            <p className="text-[11px] text-charcoal-400">
              Streaming to private bucket (<code className="text-brand-300">raw-videos</code>). File metadata and storage path will be registered in PostgreSQL upon completion.
            </p>
          </div>
        )}

        {uploadError && (
          <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-semibold text-rose-200">Upload / Creation Failed</p>
              <p className="text-[11px] text-rose-300/80 leading-relaxed">{uploadError}</p>
            </div>
          </div>
        )}

        {/* Architecture Guarantee Callout */}
        <div className="p-4 rounded-xl bg-charcoal-900/60 border border-charcoal-800 text-xs text-charcoal-300 flex items-start gap-3">
          <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold text-white">
              Cloud-Native Pipeline Guarantee
            </p>
            <p className="text-charcoal-400 leading-relaxed">
              When triggered, video analysis and FFmpeg rendering run asynchronously inside isolated cloud worker containers. Your browser never executes heavy video transcoding or exposes API keys.
            </p>
          </div>
        </div>

        {/* Submission Bar */}
        <div className="flex items-center justify-end gap-3 pt-4 border-t border-charcoal-800">
          <Button
            type="button"
            variant="ghost"
            onClick={() => onNavigate('dashboard')}
          >
            Cancel
          </Button>

          <Button
            type="submit"
            size="lg"
            isLoading={isSubmitting}
            rightIcon={<ArrowRight className="w-4 h-4" />}
            className="shadow-glow"
          >
            {draft.source.type === 'upload' ? 'Upload & Stage Project' : 'Create & Stage Project'}
          </Button>
        </div>
      </form>

      {/* Project Created Confirmation Modal */}
      {createdProject && (
        <Modal
          isOpen={true}
          onClose={() => {
            onProjectCreated(createdProject);
            setCreatedProject(null);
            onNavigate('projects');
          }}
          title="Project Staged Successfully"
          description={
            isConfigured && user
              ? 'Registered in Supabase PostgreSQL & Cloud Storage'
              : 'Saved in Local Sandbox Mode (Sign in to enable cloud workers)'
          }
          footer={
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  onProjectCreated(createdProject);
                  setCreatedProject(null);
                  onNavigate('dashboard');
                }}
              >
                Go to Dashboard
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  onProjectCreated(createdProject);
                  setCreatedProject(null);
                  onNavigate('projects');
                }}
              >
                View in Projects
              </Button>
            </>
          }
        >
          <div className="space-y-4 text-xs">
            <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 flex items-start gap-3">
              <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-white text-sm">
                  {createdProject.title}
                </p>
                <p className="text-emerald-300/80 mt-1">
                  Project persisted with {createdProject.outputRatio} framing and {createdProject.captionPreset} preset.
                </p>
              </div>
            </div>

            <div className="bg-charcoal-850 rounded-xl p-4 border border-charcoal-800 space-y-2 text-charcoal-300">
              <div className="flex justify-between border-b border-charcoal-800 pb-2">
                <span className="text-charcoal-400">Database Record:</span>
                <span className="font-mono text-emerald-400 flex items-center gap-1">
                  <Database className="w-3.5 h-3.5" />
                  {isConfigured && user ? 'Saved in Supabase public.projects' : 'Saved locally in browser'}
                </span>
              </div>
              {createdProject.storagePath && (
                <div className="flex justify-between border-b border-charcoal-800 pb-2">
                  <span className="text-charcoal-400">Storage Object:</span>
                  <span className="font-mono text-brand-300 flex items-center gap-1 truncate max-w-[260px]">
                    <HardDrive className="w-3.5 h-3.5 shrink-0" />
                    {createdProject.storagePath}
                  </span>
                </div>
              )}
              <div className="flex justify-between border-b border-charcoal-800 pb-2">
                <span className="text-charcoal-400">Source:</span>
                <span className="font-mono text-white">
                  {createdProject.source.type === 'url' ? 'External Video Stream' : createdProject.source.fileName}
                </span>
              </div>
              <div className="flex justify-between border-b border-charcoal-800 pb-2">
                <span className="text-charcoal-400">Aspect Ratio:</span>
                <span className="font-mono text-brand-300">{createdProject.outputRatio} Vertical</span>
              </div>
              <div className="flex justify-between border-b border-charcoal-800 pb-2">
                <span className="text-charcoal-400">Workflow:</span>
                <span className="font-mono text-white capitalize">
                  {createdProject.workflow.replace('_', ' ')}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-charcoal-400">Pipeline Status:</span>
                <span className={`font-mono font-semibold ${dispatchNotice ? 'text-amber-400' : 'text-emerald-400'}`}>
                  {dispatchNotice ? 'Saved (AI Dispatch Paused)' : 'Queued for Cloud Worker Ingestion'}
                </span>
              </div>
            </div>

            {dispatchNotice && (
              <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <span>{dispatchNotice}</span>
              </div>
            )}

            <div className="p-3 bg-charcoal-800/60 rounded-lg border border-charcoal-700/80 text-charcoal-400 leading-relaxed">
              <strong className="text-charcoal-200">Architecture Specification:</strong> Project has been registered into the cloud worker job queue (`worker_jobs`). When worker pods poll the queue, they fetch the raw video from storage, perform Gemini AI semantic analysis, and output finished clips.
            </div>
          </div>
        </Modal>
      )}

      {/* Authentication Modal */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
        initialMode="signin"
      />
    </div>
  );
};
