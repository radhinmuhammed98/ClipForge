import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Project, ClipItem, DashboardStats, ByokAndUsageSummary } from './types';
import { ProjectService, isValidUuid } from './services/projectService';
import { ByokService } from './services/byokService';
import { AppLayout } from './components/layout/AppLayout';
import { DashboardPage } from './pages/DashboardPage';
import { NewProjectPage } from './pages/NewProjectPage';
import { MyClipsPage } from './pages/MyClipsPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { SettingsPage } from './pages/SettingsPage';
import { AuthModal } from './components/auth/AuthModal';
import { Button } from './components/common/Button';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { actionLogger } from './utils/actionLogger';
import { Lock } from 'lucide-react';

const VALID_ROUTES = ['dashboard', 'new-project', 'my-clips', 'projects', 'settings'];

function getInitialRoute(): string {
  if (typeof window === 'undefined') return 'dashboard';
  const hashRoute = window.location.hash.replace(/^#\/?/, '').trim();
  return VALID_ROUTES.includes(hashRoute) ? hashRoute : 'dashboard';
}

const AppContent: React.FC = () => {
  const { user, isConfigured, isLoading: authLoading } = useAuth();
  const [currentPath, setCurrentPath] = useState<string>(getInitialRoute);
  const [projects, setProjects] = useState<Project[]>([]);
  const [clips, setClips] = useState<ClipItem[]>([]);
  const [selectedClip, setSelectedClip] = useState<ClipItem | null>(null);
  const [projectFilterId, setProjectFilterId] = useState<string | null>(null);
  const [byokSummary, setByokSummary] = useState<ByokAndUsageSummary | null>(null);
  const [isProtectedAuthOpen, setIsProtectedAuthOpen] = useState(false);
  const lastProjectsSigRef = useRef<string>('');
  const lastClipsSigRef = useRef<string>('');

  const refreshByokSummary = useCallback(async () => {
    if (!isConfigured || !user?.id) {
      setByokSummary(null);
      return;
    }
    const summary = await ByokService.getStatusAndUsage();
    if (summary) setByokSummary(summary);
  }, [isConfigured, user?.id]);

  // Sync state with cloud database & local fallback without redundant re-renders
  const reloadData = useCallback(async () => {
    const [loadedProjects, loadedClips] = await Promise.all([
      ProjectService.getProjects(user?.id),
      ProjectService.getClips(user?.id),
    ]);

    const nextProjectsSig = JSON.stringify(loadedProjects);
    if (nextProjectsSig !== lastProjectsSigRef.current) {
      lastProjectsSigRef.current = nextProjectsSig;
      setProjects(loadedProjects);
    }

    const nextClipsSig = JSON.stringify(loadedClips);
    if (nextClipsSig !== lastClipsSigRef.current) {
      lastClipsSigRef.current = nextClipsSig;
      setClips(loadedClips);
      setSelectedClip((prev) => {
        if (!prev) return null;
        return loadedClips.find((c) => c.id === prev.id) || prev;
      });
    }
    refreshByokSummary();
  }, [user?.id, refreshByokSummary]);

  useEffect(() => {
    reloadData();
  }, [reloadData]);

  // Poll only when authenticated AND a real DB job is actively queued/analyzing/rendering
  const hasActiveCloudWork = Boolean(
    user?.id &&
      (projects.some(
        (p) => (p.status === 'queued' || p.status === 'analyzing' || p.status === 'rendering') && isValidUuid(p.id)
      ) ||
        clips.some((c) => c.status === 'rendering' && isValidUuid(c.id)))
  );

  useEffect(() => {
    if (!hasActiveCloudWork) return;
    const timer = setInterval(() => {
      reloadData();
    }, 5000);

    return () => clearInterval(timer);
  }, [hasActiveCloudWork, reloadData]);

  useEffect(() => {
    const onHashChange = () => {
      const nextRoute = getInitialRoute();
      setCurrentPath(nextRoute);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const handleNavigate = (path: string) => {
    if (path !== 'my-clips') {
      setProjectFilterId(null);
    }
    if (typeof window !== 'undefined') {
      window.location.hash = `#/${path}`;
    }
    actionLogger.log('Navigate', `Switched view to ${path}`, 'info');
    setCurrentPath(path);
    reloadData();
  };

  const handleProjectCreated = (newProject: Project) => {
    actionLogger.log('Project Created', `"${newProject.title}" (${newProject.outputRatio})`, 'success');
    reloadData();
    handleNavigate('projects');
  };

  const handleDeleteProject = async (id: string) => {
    const proj = projects.find((p) => p.id === id);
    await ProjectService.deleteProject(id, proj?.storagePath, user?.id);
    actionLogger.log('Project Deleted', `Removed "${proj?.title || id}"`, 'info');
    await reloadData();
  };

  const handleOpenProject = (project: Project) => {
    if (project.clipCount > 0) {
      actionLogger.log('Review Highlights', `Opening ${project.clipCount} clips for "${project.title}"`, 'info');
      setProjectFilterId(project.id);
      setCurrentPath('my-clips');
      reloadData();
    } else {
      setCurrentPath('projects');
    }
  };

  const stats: DashboardStats = ProjectService.getDashboardStats(projects, clips);

  const getPageMeta = () => {
    switch (currentPath) {
      case 'dashboard':
        return {
          title: 'Dashboard Overview',
          subtitle: 'Real-time telemetry of your cloud AI video pipeline',
        };
      case 'new-project':
        return {
          title: 'New Clipping Project',
          subtitle: 'Ingest video sources and configure smart 9:16 re-framing',
        };
      case 'my-clips':
        return {
          title: 'My Clips',
          subtitle: 'Review, edit, and export AI-discovered viral shorts',
        };
      case 'projects':
        return {
          title: 'Projects Library',
          subtitle: 'Manage original video sources and active rendering pipelines',
        };
      case 'settings':
        return {
          title: 'Settings & Cloud Spec',
          subtitle: 'Configure default outputs and cloud infrastructure connections',
        };
      default:
        return {
          title: 'ClipForge',
          subtitle: 'Cloud AI Video Clipping Studio',
        };
    }
  };

  const pageMeta = getPageMeta();

  return (
    <AppLayout
      currentPath={currentPath}
      onNavigate={(path) => {
        setProjectFilterId(null);
        handleNavigate(path);
      }}
      title={pageMeta.title}
      subtitle={pageMeta.subtitle}
      projectCount={projects.length}
      clipCount={clips.length}
      totalStorageBytes={byokSummary?.usage?.total_storage_bytes ?? stats.totalStorageBytesUsed}
      workerHealth={byokSummary?.workers}
    >
      {currentPath === 'dashboard' && (
        <DashboardPage
          stats={stats}
          recentProjects={projects}
          topClips={clips}
          byokSummary={byokSummary}
          onNavigate={handleNavigate}
          onOpenProject={handleOpenProject}
          onDeleteProject={handleDeleteProject}
          onSelectClip={(clip) => {
            setSelectedClip(clip);
            handleNavigate('my-clips');
          }}
          onOpenAuthModal={() => setIsProtectedAuthOpen(true)}
        />
      )}

      {currentPath !== 'dashboard' && isConfigured && !authLoading && !user ? (
        <div className="max-w-lg mx-auto mt-12 p-8 bg-charcoal-900 border border-charcoal-800 rounded-2xl text-center space-y-4">
          <div className="w-12 h-12 rounded-xl bg-brand-500/15 border border-brand-500/30 text-brand-400 flex items-center justify-center mx-auto">
            <Lock className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-bold text-white">Sign in required</h2>
          <p className="text-xs text-charcoal-400 leading-relaxed">
            Sign in or create your free BYOK ClipForge account to upload videos, connect your Gemini key, and manage projects in isolated cloud storage.
          </p>
          <div className="flex justify-center gap-3 pt-1">
            <Button variant="primary" size="md" onClick={() => setIsProtectedAuthOpen(true)}>
              Sign In / Create Account
            </Button>
            <Button variant="outline" size="md" onClick={() => handleNavigate('dashboard')}>
              Back to Overview
            </Button>
          </div>
        </div>
      ) : (
        <>
          {currentPath === 'new-project' && (
            <NewProjectPage
              byokSummary={byokSummary}
              onProjectCreated={handleProjectCreated}
              onNavigate={handleNavigate}
            />
          )}

          {currentPath === 'my-clips' && (
            <MyClipsPage
              clips={clips}
              selectedClip={selectedClip}
              projectFilterId={projectFilterId}
              onClearProjectFilter={() => setProjectFilterId(null)}
              onSelectClip={(clip) => setSelectedClip(clip)}
              onNavigate={handleNavigate}
              onClipUpdated={reloadData}
            />
          )}

          {currentPath === 'projects' && (
            <ProjectsPage
              projects={projects}
              onNavigate={handleNavigate}
              onOpenProject={handleOpenProject}
              onDeleteProject={handleDeleteProject}
              onProjectUpdated={reloadData}
            />
          )}

          {currentPath === 'settings' && (
            <SettingsPage byokSummary={byokSummary} onByokUpdated={refreshByokSummary} />
          )}
        </>
      )}

      <AuthModal
        isOpen={isProtectedAuthOpen}
        onClose={() => setIsProtectedAuthOpen(false)}
      />
    </AppLayout>
  );
};

export const App: React.FC = () => {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  );
};

export default App;
