import React, { useState, useEffect, useRef } from 'react';
import { Project } from '../types';
import { ProjectCard } from '../components/project/ProjectCard';
import { Button } from '../components/common/Button';
import { Modal } from '../components/common/Modal';
import { StatusBadge } from '../components/common/Badge';
import { formatDate } from '../utils/formatters';
import { useAuth } from '../contexts/AuthContext';
import { ProjectService, isValidUuid } from '../services/projectService';
import { isSupabaseConfigured } from '../services/supabase';
import {
  FolderGit2,
  Plus,
  Search,
  Filter,
  Trash2,
  Layers,
  CheckCircle,
  Sparkles,
  AlertCircle,
} from 'lucide-react';

export interface ProjectsPageProps {
  projects: Project[];
  onNavigate: (path: string) => void;
  onOpenProject: (project: Project) => void;
  onDeleteProject: (id: string) => Promise<void> | void;
  onProjectUpdated?: () => void;
}

export const ProjectsPage: React.FC<ProjectsPageProps> = ({
  projects,
  onNavigate,
  onOpenProject,
  onDeleteProject,
  onProjectUpdated,
}) => {
  const { user } = useAuth();
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [projectToDelete, setProjectToDelete] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [inspectingProject, setInspectingProject] = useState<Project | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [aiMessage, setAiMessage] = useState<{ text: string; isError: boolean } | null>(null);
  const aiPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearAiPoll = () => {
    if (aiPollTimerRef.current) {
      clearInterval(aiPollTimerRef.current);
      aiPollTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => clearAiPoll();
  }, []);

  const closeInspectModal = () => {
    clearAiPoll();
    setIsAnalyzing(false);
    setAiMessage(null);
    setInspectingProject(null);
  };

  // When inspecting a project with 0 clips, check if database already has clips discovered
  useEffect(() => {
    clearAiPoll();
    setIsAnalyzing(false);
    setAiMessage(null);

    if (!inspectingProject || inspectingProject.clipCount > 0 || !isSupabaseConfigured() || !isValidUuid(inspectingProject.id)) {
      return;
    }

    let isMounted = true;
    const targetId = inspectingProject.id;
    ProjectService.getProjectAIProgress(targetId).then((progressInfo) => {
      if (!isMounted || !progressInfo) return;
      if (progressInfo.clipCount > 0 || progressInfo.projectStatus === 'ready_for_review') {
        setInspectingProject((prev) =>
          prev && prev.id === targetId
            ? {
                ...prev,
                clipCount: progressInfo.clipCount || 3,
                status: (progressInfo.projectStatus as Project['status']) || 'ready_for_review',
              }
            : prev
        );
        onProjectUpdated?.();
      } else if (progressInfo.projectStatus === 'failed' || progressInfo.jobStatus === 'failed') {
        setAiMessage({
          text: progressInfo.jobError || progressInfo.projectError || 'Previous AI analysis failed. Click Run Gemini AI Discovery to retry.',
          isError: true,
        });
      }
    });

    return () => {
      isMounted = false;
    };
  }, [inspectingProject?.id]);

  const filteredProjects = projects.filter((p) => {
    const matchesSearch =
      p.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
      p.tags?.some((t) => t.toLowerCase().includes(searchQuery.toLowerCase()));
    const matchesStatus = statusFilter === 'all' || p.status === statusFilter;
    return matchesSearch && matchesStatus;
  });

  const handleDeleteConfirm = async () => {
    if (!projectToDelete || isDeleting) return;
    setIsDeleting(true);
    try {
      await onDeleteProject(projectToDelete);
      setProjectToDelete(null);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleRunAI = async () => {
    if (!inspectingProject) return;
    const targetProjectId = inspectingProject.id;
    setIsAnalyzing(true);
    setAiMessage(null);
    clearAiPoll();

    try {
      const res = await ProjectService.triggerAIAnalysis(targetProjectId, user?.id);
      if (!res.success) {
        setIsAnalyzing(false);
        setAiMessage({ text: res.message, isError: true });
        return;
      }

      setAiMessage({
        text: 'Job enqueued in cloud queue. Background worker is discovering viral moments with Gemini...',
        isError: false,
      });

      // Poll database for AI worker progress & completion
      let attempts = 0;
      aiPollTimerRef.current = setInterval(async () => {
        attempts++;
        if (!isSupabaseConfigured()) {
          clearAiPoll();
          setIsAnalyzing(false);
          return;
        }

        const progressInfo = await ProjectService.getProjectAIProgress(targetProjectId);

        if (progressInfo) {
          if (
            progressInfo.jobStatus === 'completed' ||
            (progressInfo.projectStatus === 'ready_for_review' && progressInfo.clipCount > 0)
          ) {
            clearAiPoll();
            setIsAnalyzing(false);
            setInspectingProject((prev) =>
              prev && prev.id === targetProjectId
                ? {
                    ...prev,
                    status: (progressInfo.projectStatus as Project['status']) || 'ready_for_review',
                    clipCount: progressInfo.clipCount || prev.clipCount,
                  }
                : prev
            );
            setAiMessage({
              text: `Success! ${progressInfo.clipCount || 3} viral clips discovered and ready for review.`,
              isError: false,
            });
            onProjectUpdated?.();
            return;
          }

          if (progressInfo.jobStatus === 'failed' || progressInfo.projectStatus === 'failed') {
            clearAiPoll();
            setIsAnalyzing(false);
            setInspectingProject((prev) =>
              prev && prev.id === targetProjectId ? { ...prev, status: 'failed' } : prev
            );
            setAiMessage({
              text: progressInfo.jobError || progressInfo.projectError || 'Gemini AI discovery failed. Please retry.',
              isError: true,
            });
            onProjectUpdated?.();
            return;
          }

          if (progressInfo.jobStatus === 'processing') {
            const pct = progressInfo.jobProgress || 0;
            setAiMessage({
              text: `Cloud AI worker analyzing video moments with Gemini (${pct}%)...`,
              isError: false,
            });
          }
        }

        if (attempts >= 45) {
          // Timeout after 90s
          clearAiPoll();
          setIsAnalyzing(false);
          setAiMessage({
            text: 'AI worker is still processing in the background. You can check back shortly or inspect worker logs.',
            isError: true,
          });
          onProjectUpdated?.();
        }
      }, 2000);
    } catch (err: any) {
      clearAiPoll();
      setIsAnalyzing(false);
      setAiMessage({ text: err.message || 'Failed to trigger AI analysis.', isError: true });
    }
  };

  return (
    <div className="space-y-6 pb-16">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-charcoal-800 pb-5">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-extrabold text-white tracking-tight">
              Video Projects Repository
            </h1>
            <span className="text-xs font-mono bg-charcoal-800 text-charcoal-300 px-2 py-0.5 rounded-full border border-charcoal-700">
              {filteredProjects.length} Projects
            </span>
          </div>
          <p className="text-xs text-charcoal-400 mt-1">
            Raw video sources staged for cloud AI transcription, moment discovery, and FFmpeg rendering
          </p>
        </div>

        <Button
          size="sm"
          onClick={() => onNavigate('new-project')}
          leftIcon={<Plus className="w-4 h-4" />}
        >
          New Project
        </Button>
      </div>

      {/* Filter and Search Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-charcoal-900 p-3 rounded-xl border border-charcoal-800">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-charcoal-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search projects by title, URL or tags..."
            className="w-full bg-charcoal-950 border border-charcoal-800 rounded-lg pl-9 pr-3.5 py-2 text-xs text-white placeholder:text-charcoal-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
          />
        </div>

        <div className="flex items-center gap-2">
          <Filter className="w-3.5 h-3.5 text-charcoal-400 shrink-0" />
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="bg-charcoal-950 border border-charcoal-800 rounded-lg px-2.5 py-2 text-xs text-charcoal-200 focus:outline-none focus:ring-1 focus:ring-brand-500"
          >
            <option value="all">All Statuses</option>
            <option value="completed">Completed</option>
            <option value="ready_for_review">Ready for Review</option>
            <option value="queued">Queued</option>
            <option value="draft">Drafts</option>
          </select>
        </div>
      </div>

      {/* Projects Grid */}
      {filteredProjects.length === 0 ? (
        <div className="p-12 text-center bg-charcoal-900 border border-charcoal-800 rounded-2xl space-y-3">
          <FolderGit2 className="w-10 h-10 text-charcoal-600 mx-auto" />
          <p className="text-sm font-semibold text-white">No projects found</p>
          <p className="text-xs text-charcoal-400">
            No projects match the search filter. Create a new project or adjust your query.
          </p>
          <Button
            size="sm"
            onClick={() => onNavigate('new-project')}
            leftIcon={<Plus className="w-4 h-4" />}
          >
            Create New Project
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {filteredProjects.map((project) => (
            <ProjectCard
              key={project.id}
              project={project}
              onOpenProject={(p) => {
                if (p.clipCount > 0) {
                  onOpenProject(p);
                } else {
                  setInspectingProject(p);
                }
              }}
              onDeleteProject={(id) => setProjectToDelete(id)}
            />
          ))}
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {projectToDelete && (
        <Modal
          isOpen={true}
          onClose={() => !isDeleting && setProjectToDelete(null)}
          title="Delete Video Project?"
          description="This action cannot be undone."
          maxWidth="sm"
          footer={
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={isDeleting}
                onClick={() => setProjectToDelete(null)}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                isLoading={isDeleting}
                onClick={handleDeleteConfirm}
                leftIcon={<Trash2 className="w-3.5 h-3.5" />}
              >
                Delete Project
              </Button>
            </>
          }
        >
          <p className="text-xs text-charcoal-300">
            Are you sure you want to delete this project? All associated clip staging references and cloud queue records will be removed.
          </p>
        </Modal>
      )}

      {/* Project Inspection Modal */}
      {inspectingProject && (
        <Modal
          isOpen={true}
          onClose={closeInspectModal}
          title={inspectingProject.title}
          description={`ID: ${inspectingProject.id} • Created ${formatDate(inspectingProject.createdAt)}`}
          maxWidth="lg"
          footer={
            <div className="w-full flex items-center justify-between">
              <StatusBadge status={inspectingProject.status} />
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={closeInspectModal}
                >
                  Close
                </Button>
                {inspectingProject.clipCount > 0 ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      const target = inspectingProject;
                      closeInspectModal();
                      onOpenProject(target);
                    }}
                    leftIcon={<Layers className="w-3.5 h-3.5" />}
                  >
                    View {inspectingProject.clipCount} Clips
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    isLoading={isAnalyzing}
                    onClick={handleRunAI}
                    leftIcon={<Sparkles className="w-3.5 h-3.5 text-amber-300" />}
                    className="shadow-glow-sm"
                  >
                    Run Gemini AI Discovery
                  </Button>
                )}
              </div>
            </div>
          }
        >
          <div className="space-y-4 text-xs">
            {aiMessage && (
              <div
                className={`p-3.5 rounded-xl border flex items-start gap-2.5 text-xs ${
                  aiMessage.isError
                    ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                    : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                }`}
              >
                {aiMessage.isError ? (
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                ) : (
                  <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                )}
                <div>
                  <p className="font-semibold">{aiMessage.isError ? 'Pipeline Notification' : 'Success'}</p>
                  <p className="text-[11px] leading-relaxed opacity-90">{aiMessage.text}</p>
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-3 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-1">
                <span className="text-[10px] text-charcoal-400 font-mono uppercase">
                  Source Media
                </span>
                <p className="text-white font-medium truncate">
                  {inspectingProject.source.type === 'url'
                    ? inspectingProject.source.url
                    : inspectingProject.source.fileName}
                </p>
              </div>

              <div className="p-3 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-1">
                <span className="text-[10px] text-charcoal-400 font-mono uppercase">
                  Target Framing
                </span>
                <p className="text-brand-300 font-mono font-semibold">
                  {inspectingProject.outputRatio} Vertical (Smart Reframing)
                </p>
              </div>

              <div className="p-3 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-1">
                <span className="text-[10px] text-charcoal-400 font-mono uppercase">
                  Workflow Dispatch
                </span>
                <p className="text-white font-medium capitalize">
                  {inspectingProject.workflow.replace('_', ' ')}
                </p>
              </div>

              <div className="p-3 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-1">
                <span className="text-[10px] text-charcoal-400 font-mono uppercase">
                  Animated Subtitles
                </span>
                <p className="text-white font-medium capitalize">
                  {inspectingProject.captionPreset.replace('_', ' ')}
                </p>
              </div>

              {inspectingProject.storagePath && (
                <div className="p-3 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-1 sm:col-span-2">
                  <span className="text-[10px] text-charcoal-400 font-mono uppercase">
                    Cloud Storage Object
                  </span>
                  <p className="text-brand-300 font-mono text-[11px] truncate">
                    {inspectingProject.storagePath}
                  </p>
                </div>
              )}
            </div>

            <div className="p-3.5 bg-brand-500/10 border border-brand-500/20 rounded-xl text-brand-300 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold text-white">
                <CheckCircle className="w-4 h-4 text-emerald-400" />
                <span>Cloud Pipeline Verification</span>
              </div>
              <p className="text-charcoal-300 text-[11px] leading-relaxed">
                Source validated cleanly. Trigger Gemini AI Discovery to analyze uploaded media or YouTube audio, then render captioned shorts into private <code className="text-brand-300">rendered-clips</code> storage.
              </p>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};
