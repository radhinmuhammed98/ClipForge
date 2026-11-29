import React from 'react';
import { Card } from '../common/Card';
import { Database, HardDrive, ArrowRight, Server, ShieldCheck } from 'lucide-react';
import { Button } from '../common/Button';
import { useAuth } from '../../contexts/AuthContext';

export interface PipelineStatusBannerProps {
  onLearnMore?: () => void;
  onNewProject?: () => void;
}

export const PipelineStatusBanner: React.FC<PipelineStatusBannerProps> = ({
  onLearnMore,
  onNewProject,
}) => {
  const { isConfigured, user } = useAuth();

  return (
    <Card className="bg-gradient-to-r from-charcoal-900 via-charcoal-850 to-charcoal-900 border-charcoal-800 p-6 relative overflow-hidden">
      {/* Decorative subtle violet radial glow */}
      <div className="absolute right-0 top-0 w-96 h-96 bg-brand-600/10 rounded-full blur-3xl pointer-events-none -mr-20 -mt-20" />

      <div className="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
        <div className="space-y-2 max-w-2xl">
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-brand-500/15 border border-brand-500/30 text-brand-300 text-xs font-medium">
            <ShieldCheck className="w-3.5 h-3.5 text-brand-400" />
            <span>
              ClipForge AI Studio • {isConfigured ? (user ? 'Supabase Cloud Connected' : 'Supabase Configured (Sign In Required)') : 'Local Sandbox Mode'}
            </span>
          </div>

          <h2 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
            Cloud-Backed AI Video Clipping &amp; Vertical Rendering
          </h2>

          <p className="text-xs sm:text-sm text-charcoal-300 leading-relaxed">
            Videos upload to private <code className="text-brand-300 font-mono">raw-videos</code> storage, are analyzed by Gemini multimodal AI for viral hooks, and render into captioned shorts via FFmpeg workers into <code className="text-brand-300 font-mono">rendered-clips</code>.
          </p>

          <div className="flex flex-wrap items-center gap-4 pt-2 text-xs text-charcoal-400 font-mono">
            <span className="flex items-center gap-1.5 text-emerald-400">
              <Database className="w-3.5 h-3.5" />
              DB: PostgreSQL (RLS Active)
            </span>
            <span className="flex items-center gap-1.5 text-brand-300">
              <HardDrive className="w-3.5 h-3.5" />
              Storage: raw-videos &amp; rendered-clips
            </span>
            <span className="flex items-center gap-1.5 text-emerald-400">
              <Server className="w-3.5 h-3.5" />
              Workers: AI &amp; FFmpeg Queue Ready
            </span>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 shrink-0">
          {onLearnMore && (
            <Button
              variant="outline"
              size="md"
              onClick={onLearnMore}
              className="text-xs"
            >
              Backend Architecture
            </Button>
          )}

          {onNewProject && (
            <Button
              variant="primary"
              size="md"
              onClick={onNewProject}
              rightIcon={<ArrowRight className="w-4 h-4" />}
              className="shadow-glow"
            >
              Create New Project
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
};
