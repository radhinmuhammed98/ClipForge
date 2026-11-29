import React from 'react';
import { Project, ClipItem, DashboardStats, ByokAndUsageSummary } from '../types';
import { StatWidget } from '../components/dashboard/StatWidget';
import { PipelineStatusBanner } from '../components/dashboard/PipelineStatusBanner';
import { WelcomeOnboardingCard } from '../components/onboarding/WelcomeOnboardingCard';
import { UsageQuotaPanel } from '../components/dashboard/UsageQuotaPanel';
import { ProjectCard } from '../components/project/ProjectCard';
import { Button } from '../components/common/Button';
import { useAuth } from '../contexts/AuthContext';
import {
  FolderGit2,
  Film,
  Clock,
  HardDrive,
  ArrowRight,
  TrendingUp,
  PlusCircle,
  Play,
  Lock,
} from 'lucide-react';
import { formatDuration, formatFileSize } from '../utils/formatters';

export interface DashboardPageProps {
  stats: DashboardStats;
  recentProjects: Project[];
  topClips: ClipItem[];
  byokSummary?: ByokAndUsageSummary | null;
  onNavigate: (path: string) => void;
  onOpenProject: (project: Project) => void;
  onDeleteProject: (id: string) => void;
  onSelectClip?: (clip: ClipItem) => void;
  onOpenAuthModal?: () => void;
}

export const DashboardPage: React.FC<DashboardPageProps> = ({
  stats,
  recentProjects,
  topClips,
  byokSummary,
  onNavigate,
  onOpenProject,
  onDeleteProject,
  onSelectClip,
  onOpenAuthModal,
}) => {
  const { user, profile, isConfigured } = useAuth();

  return (
    <div className="space-y-8 pb-12">
      {/* Onboarding Checklist for newly registered / non-BYOK signed-in users */}
      {isConfigured && user && (
        <WelcomeOnboardingCard
          userName={profile?.fullName || user.email?.split('@')[0]}
          byok={byokSummary?.byok}
          hasProjects={recentProjects.length > 0}
          onConfigureKey={() => onNavigate('settings')}
          onCreateProject={() => onNavigate('new-project')}
        />
      )}

      {/* Signed-out Public SaaS Callout */}
      {isConfigured && !user && (
        <div className="p-6 rounded-2xl bg-gradient-to-r from-charcoal-900 via-brand-950/30 to-charcoal-900 border border-brand-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-white flex items-center gap-2">
              <Lock className="w-4 h-4 text-brand-400" />
              <span>Sign in or Create Your Free BYOK Studio Account</span>
            </h2>
            <p className="text-xs text-charcoal-300 max-w-2xl">
              Bring your own Google Gemini API key to analyze long-form videos with multimodal AI, edit viral hooks, and render vertical MP4s in isolated cloud storage.
            </p>
          </div>
          {onOpenAuthModal && (
            <Button variant="primary" size="md" onClick={onOpenAuthModal} className="shrink-0 shadow-glow">
              Sign In / Create Account
            </Button>
          )}
        </div>
      )}

      {/* Cloud Architecture Hero Banner */}
      <PipelineStatusBanner
        onNewProject={() => onNavigate('new-project')}
        onLearnMore={() => onNavigate('settings')}
      />

      {/* Live Infrastructure Quotas & Usage (Authenticated) */}
      {user && byokSummary && <UsageQuotaPanel summary={byokSummary} />}

      {/* Metric Stat Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatWidget
          label="Total Projects"
          value={stats.totalProjects}
          change={`${recentProjects.filter((p) => p.status === 'ready_for_review' || p.status === 'completed').length} ready`}
          changeType="positive"
          icon={<FolderGit2 className="w-5 h-5" />}
          hint="PostgreSQL RLS"
        />
        <StatWidget
          label="Clips Generated"
          value={stats.totalClipsGenerated}
          change={`${topClips.filter((c) => c.status === 'exported').length} rendered`}
          changeType="positive"
          icon={<Film className="w-5 h-5 text-brand-400" />}
          hint="9:16 Vertical"
        />
        <StatWidget
          label="Source Analyzed"
          value={`${stats.totalMinutesAnalyzed} min`}
          change="BYOK Gemini"
          changeType="neutral"
          icon={<Clock className="w-5 h-5 text-amber-400" />}
          hint="Zero client CPU"
        />
        <StatWidget
          label="Storage Allocated"
          value={formatFileSize(byokSummary?.usage.total_storage_bytes ?? (stats.totalStorageBytesUsed || 0))}
          change="Private Bucket"
          changeType="positive"
          icon={<HardDrive className="w-5 h-5 text-emerald-400" />}
          hint="raw-videos"
        />
      </div>

      {/* Recent Projects Section */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-white tracking-tight">
              Recent Video Projects
            </h2>
            <p className="text-xs text-charcoal-400 mt-0.5">
              Source videos staged in Supabase Storage with metadata saved in PostgreSQL
            </p>
          </div>

          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onNavigate('projects')}
              rightIcon={<ArrowRight className="w-3.5 h-3.5" />}
              className="text-xs"
            >
              View All Projects
            </Button>
          </div>
        </div>

        {recentProjects.length === 0 ? (
          <div className="p-8 text-center bg-charcoal-900 border border-charcoal-800 rounded-2xl space-y-3">
            <div className="w-12 h-12 rounded-xl bg-charcoal-800 flex items-center justify-center text-charcoal-400 mx-auto">
              <FolderGit2 className="w-6 h-6" />
            </div>
            <p className="text-sm font-semibold text-white">No projects created yet</p>
            <p className="text-xs text-charcoal-400 max-w-sm mx-auto">
              Start by pasting a YouTube link or uploading a video file to store your first video and queue it for clipping.
            </p>
            <Button
              size="sm"
              onClick={() => onNavigate('new-project')}
              leftIcon={<PlusCircle className="w-4 h-4" />}
            >
              Start New Project
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {recentProjects.slice(0, 3).map((project) => (
              <ProjectCard
                key={project.id}
                project={project}
                onOpenProject={onOpenProject}
                onDeleteProject={onDeleteProject}
              />
            ))}
          </div>
        )}
      </div>

      {/* Top Performing AI Clips Section */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-bold text-white tracking-tight">
                Top AI Viral Highlights
              </h2>
              <span className="text-[10px] font-mono uppercase bg-emerald-500/15 text-emerald-300 px-2 py-0.5 rounded border border-emerald-500/30 font-semibold">
                BYOK Gemini Scored
              </span>
            </div>
            <p className="text-xs text-charcoal-400 mt-0.5">
              Shorts with high viral hook probability and animated captions ready
            </p>
          </div>

          <Button
            size="sm"
            variant="ghost"
            onClick={() => onNavigate('my-clips')}
            rightIcon={<ArrowRight className="w-3.5 h-3.5" />}
            className="text-xs"
          >
            Open Clips Library
          </Button>
        </div>

        {topClips.length === 0 ? (
          <div className="p-8 text-center bg-charcoal-900 border border-charcoal-800 rounded-2xl space-y-2">
            <Film className="w-7 h-7 text-charcoal-500 mx-auto" />
            <p className="text-sm font-semibold text-white">No AI clips discovered yet</p>
            <p className="text-xs text-charcoal-400 max-w-md mx-auto">
              Create a project and run Gemini AI discovery with your personal API key to populate reviewable vertical shorts here.
            </p>
          </div>
        ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {topClips.slice(0, 4).map((clip) => (
            <div
              key={clip.id}
              onClick={() => onSelectClip && onSelectClip(clip)}
              className="bg-charcoal-900 border border-charcoal-800 rounded-xl overflow-hidden hover:border-brand-500/50 hover:shadow-glow-sm transition-all duration-200 cursor-pointer group flex flex-col justify-between"
            >
              <div>
                {/* 9:16 Aspect ratio miniature thumbnail */}
                <div className="relative aspect-[9/12] w-full bg-charcoal-950 overflow-hidden">
                  <img
                    src={clip.thumbnailUrl}
                    alt={clip.title}
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300 opacity-80 group-hover:opacity-100"
                  />

                  {/* Virality Score Badge */}
                  <div className="absolute top-2.5 left-2.5 bg-charcoal-950/90 backdrop-blur-md px-2 py-1 rounded-md border border-brand-500/40 text-brand-300 font-mono text-xs font-bold flex items-center gap-1 shadow-md">
                    <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
                    <span>{clip.viralityScore}/100</span>
                  </div>

                  {/* Duration Badge */}
                  <div className="absolute bottom-2.5 right-2.5 bg-charcoal-950/90 backdrop-blur-sm text-white font-mono text-[10px] px-1.5 py-0.5 rounded border border-charcoal-700">
                    {formatDuration(clip.durationSeconds)}
                  </div>

                  {/* Play overlay button */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity bg-charcoal-950/40">
                    <div className="w-10 h-10 rounded-full bg-brand-500 text-white flex items-center justify-center shadow-glow">
                      <Play className="w-4 h-4 fill-white translate-x-0.5" />
                    </div>
                  </div>
                </div>

                <div className="p-3.5 space-y-1.5">
                  <h4 className="text-xs font-semibold text-white line-clamp-2 leading-snug group-hover:text-brand-300 transition-colors">
                    {clip.title}
                  </h4>
                  <p className="text-[11px] text-charcoal-400 line-clamp-2">
                    {clip.summary}
                  </p>
                </div>
              </div>

              <div className="p-3 pt-0 text-[10px] text-charcoal-400 border-t border-charcoal-800/60 mt-2 flex items-center justify-between">
                <span className="capitalize font-mono text-charcoal-400">
                  {clip.captionPreset.replace('_', ' ')}
                </span>
                <span className="text-emerald-400 font-medium">Ready</span>
              </div>
            </div>
          ))}
        </div>
        )}
      </div>
    </div>
  );
};
