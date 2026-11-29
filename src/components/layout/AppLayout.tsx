import React, { useState, useEffect } from 'react';
import { Sidebar } from './Sidebar';
import { Header } from './Header';
import { MobileNav } from './MobileNav';
import { Modal } from '../common/Modal';
import { Button } from '../common/Button';
import { AuthModal } from '../auth/AuthModal';
import { useAuth } from '../../contexts/AuthContext';
import { ShieldCheck, Cloud, Cpu, Lock, Database, Trash2, Copy, Check } from 'lucide-react';
import { actionLogger, ActionLogEntry } from '../../utils/actionLogger';
import { WorkerHealthSummary } from '../../types';

export interface AppLayoutProps {
  currentPath: string;
  onNavigate: (path: string) => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  projectCount?: number;
  clipCount?: number;
  totalStorageBytes?: number;
  workerHealth?: WorkerHealthSummary;
}

export const AppLayout: React.FC<AppLayoutProps> = ({
  currentPath,
  onNavigate,
  title,
  subtitle,
  children,
  projectCount,
  clipCount,
  totalStorageBytes,
  workerHealth,
}) => {
  const { isPasswordRecovery } = useAuth();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isPipelineModalOpen, setIsPipelineModalOpen] = useState(false);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);

  useEffect(() => {
    if (isPasswordRecovery) {
      setIsAuthModalOpen(true);
    }
  }, [isPasswordRecovery]);
  const [isLogsModalOpen, setIsLogsModalOpen] = useState(false);
  const [logs, setLogs] = useState<ActionLogEntry[]>([]);
  const [copiedLogs, setCopiedLogs] = useState(false);

  useEffect(() => {
    return actionLogger.subscribe(setLogs);
  }, []);

  const hasLogError = logs.some((l) => l.level === 'error');

  return (
    <div className="flex h-screen bg-charcoal-950 text-charcoal-100 overflow-hidden">
      {/* Desktop Sidebar */}
      <Sidebar
        currentPath={currentPath}
        onNavigate={onNavigate}
        className="hidden lg:flex"
        onOpenAuthModal={() => setIsAuthModalOpen(true)}
        projectCount={projectCount}
        clipCount={clipCount}
        totalStorageBytes={totalStorageBytes}
        workerHealth={workerHealth}
      />

      {/* Mobile Drawer */}
      <MobileNav
        isOpen={isMobileMenuOpen}
        onClose={() => setIsMobileMenuOpen(false)}
        currentPath={currentPath}
        onNavigate={onNavigate}
        onOpenAuthModal={() => setIsAuthModalOpen(true)}
        projectCount={projectCount}
        clipCount={clipCount}
        totalStorageBytes={totalStorageBytes}
        workerHealth={workerHealth}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <Header
          title={title}
          subtitle={subtitle}
          onOpenMobileMenu={() => setIsMobileMenuOpen(true)}
          onNewProjectClick={() => onNavigate('new-project')}
          onOpenPipelineModal={() => setIsPipelineModalOpen(true)}
          onOpenAuthModal={() => setIsAuthModalOpen(true)}
          onOpenLogsModal={() => setIsLogsModalOpen(true)}
          logCount={logs.length}
          hasLogError={hasLogError}
        />

        <main className="flex-1 overflow-y-auto px-4 py-6 sm:px-6 lg:px-8 max-w-7xl w-full mx-auto">
          {children}
        </main>
      </div>

      {/* Authentication Modal */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
      />

      {/* Cloud Architecture Explainer Modal */}
      <Modal
        isOpen={isPipelineModalOpen}
        onClose={() => setIsPipelineModalOpen(false)}
        title="ClipForge Cloud Architecture Specification"
        description="End-to-end processing pipeline across Supabase, Gemini Files API, and FFmpeg workers"
        maxWidth="lg"
        footer={
          <Button size="sm" onClick={() => setIsPipelineModalOpen(false)}>
            Close Overview
          </Button>
        }
      >
        <div className="space-y-4 text-xs text-charcoal-300">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3.5 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-1.5">
              <div className="flex items-center gap-2 text-emerald-400 font-semibold text-sm">
                <Database className="w-4 h-4" />
                <span>Supabase PostgreSQL + RLS</span>
              </div>
              <p className="text-charcoal-400">
                User projects, metadata, and clips are protected with Row Level Security (`auth.uid() = user_id`). No user can see or modify another user's projects.
              </p>
            </div>

            <div className="p-3.5 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-1.5">
              <div className="flex items-center gap-2 text-brand-400 font-semibold text-sm">
                <Cloud className="w-4 h-4" />
                <span>Private Cloud Storage</span>
              </div>
              <p className="text-charcoal-400">
                Uploaded video files stream directly into a private storage bucket (<code className="text-brand-300">raw-videos</code>) with folder-based security rules (<code className="text-brand-300">raw-videos/&#123;user_id&#125;/*</code>).
              </p>
            </div>

            <div className="p-3.5 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-1.5">
              <div className="flex items-center gap-2 text-brand-400 font-semibold text-sm">
                <Lock className="w-4 h-4" />
                <span>Zero Secret Exposure</span>
              </div>
              <p className="text-charcoal-400">
                Never bundle service-role keys, Gemini API tokens, or OpenRouter keys in frontend code. Only the public Supabase Anon key is used in Vite.
              </p>
            </div>

            <div className="p-3.5 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-1.5">
              <div className="flex items-center gap-2 text-emerald-400 font-semibold text-sm">
                <Cpu className="w-4 h-4" />
                <span>AI Decoupled from Render</span>
              </div>
              <p className="text-charcoal-400">
                Job records in `worker_jobs` decouple semantic moment discovery from video transcoding. Cloud workers run asynchronously.
              </p>
            </div>
          </div>

          <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
            <p>
              <strong>Cloud Pipeline Status:</strong> PostgreSQL RLS, private <code className="text-emerald-200">raw-videos</code> / <code className="text-emerald-200">rendered-clips</code> buckets, Edge Function queue dispatchers, Gemini media analysis, and FFmpeg rendering workers are wired end-to-end.
            </p>
          </div>
        </div>
      </Modal>

      {/* Live Action & Pipeline Logs Modal */}
      <Modal
        isOpen={isLogsModalOpen}
        onClose={() => setIsLogsModalOpen(false)}
        title="Live Action & Pipeline Logs"
        description="Real-time trace of UI actions, Supabase queries, Edge Functions, and worker progress"
        maxWidth="xl"
        footer={
          <div className="w-full flex items-center justify-between">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => actionLogger.clear()}
              leftIcon={<Trash2 className="w-3.5 h-3.5" />}
            >
              Clear Logs
            </Button>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const text = logs
                    .map((l) => `[${l.timestamp}] [${l.level.toUpperCase()}] [${l.action}] ${l.detail}`)
                    .join('\n');
                  navigator.clipboard.writeText(text || 'No logs recorded.');
                  setCopiedLogs(true);
                  setTimeout(() => setCopiedLogs(false), 2000);
                }}
                leftIcon={copiedLogs ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              >
                {copiedLogs ? 'Copied' : 'Copy All'}
              </Button>
              <Button size="sm" onClick={() => setIsLogsModalOpen(false)}>
                Close
              </Button>
            </div>
          </div>
        }
      >
        <div className="bg-charcoal-950 border border-charcoal-800 rounded-xl p-3 max-h-80 overflow-y-auto space-y-2 font-mono text-[11px]">
          {logs.length === 0 ? (
            <p className="text-charcoal-500 text-center py-6">
              No actions recorded yet. Interact with projects, AI discovery, or clips to trace live events.
            </p>
          ) : (
            logs.map((entry) => (
              <div
                key={entry.id}
                className="p-2 rounded-lg bg-charcoal-900/80 border border-charcoal-800/80 flex items-start gap-2.5"
              >
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] uppercase font-bold shrink-0 ${
                    entry.level === 'error'
                      ? 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                      : entry.level === 'warn'
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                      : entry.level === 'success'
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                      : 'bg-brand-500/20 text-brand-300 border border-brand-500/30'
                  }`}
                >
                  {entry.action}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-charcoal-200 break-words">{entry.detail}</p>
                  <p className="text-[10px] text-charcoal-500 mt-0.5">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </p>
                </div>
              </div>
            ))
          )}
        </div>
      </Modal>
    </div>
  );
};
