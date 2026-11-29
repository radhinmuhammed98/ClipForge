import React from 'react';
import { Menu, Plus, Cpu, Terminal, ExternalLink, UserCircle, LogIn, Database } from 'lucide-react';
import { Button } from '../common/Button';
import { useAuth } from '../../contexts/AuthContext';

export interface HeaderProps {
  title: string;
  subtitle?: string;
  onOpenMobileMenu: () => void;
  onNewProjectClick: () => void;
  onOpenPipelineModal?: () => void;
  onOpenAuthModal?: () => void;
  onOpenLogsModal?: () => void;
  logCount?: number;
  hasLogError?: boolean;
}

export const Header: React.FC<HeaderProps> = ({
  title,
  subtitle,
  onOpenMobileMenu,
  onNewProjectClick,
  onOpenPipelineModal,
  onOpenAuthModal,
  onOpenLogsModal,
  logCount = 0,
  hasLogError = false,
}) => {
  const { user, isConfigured } = useAuth();

  return (
    <header className="h-16 px-4 sm:px-6 bg-charcoal-900/90 backdrop-blur-md border-b border-charcoal-800 flex items-center justify-between sticky top-0 z-20">
      {/* Left: Mobile hamburger & title */}
      <div className="flex items-center gap-3">
        <button
          onClick={onOpenMobileMenu}
          className="lg:hidden p-2 rounded-lg text-charcoal-400 hover:text-white hover:bg-charcoal-800 transition-colors"
          aria-label="Open navigation menu"
        >
          <Menu className="w-5 h-5" />
        </button>

        <div>
          <h1 className="text-base sm:text-lg font-bold text-white tracking-tight leading-tight">
            {title}
          </h1>
          {subtitle && (
            <p className="hidden sm:block text-xs text-charcoal-400 mt-0.5">
              {subtitle}
            </p>
          )}
        </div>
      </div>

      {/* Right: Architecture Pill + Auth + Action Button */}
      <div className="flex items-center gap-2.5 sm:gap-3">
        {/* Backend / Architecture Pill */}
        <button
          onClick={onOpenPipelineModal}
          className="hidden md:flex items-center gap-2 px-3 py-1.5 rounded-full bg-charcoal-800/80 hover:bg-charcoal-750 border border-charcoal-700/80 text-xs text-charcoal-300 hover:text-white transition-all group"
          title="Click to view cloud backend & pipeline architecture"
        >
          {isConfigured ? (
            <Database className="w-3.5 h-3.5 text-emerald-400" />
          ) : (
            <Cpu className="w-3.5 h-3.5 text-brand-400 group-hover:rotate-12 transition-transform" />
          )}
          <span>{isConfigured ? 'Supabase Connected' : 'Cloud Architecture'}</span>
          <span className="text-[10px] font-mono text-charcoal-400 bg-charcoal-900 px-1.5 py-0.5 rounded border border-charcoal-700">
            RLS Active
          </span>
          <ExternalLink className="w-3 h-3 text-charcoal-500" />
        </button>

        {/* Auth Button */}
        {user ? (
          <button
            onClick={onOpenAuthModal}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-charcoal-850 hover:bg-charcoal-800 text-charcoal-300 hover:text-white border border-charcoal-750 transition-colors"
            title={`Signed in as ${user.email}`}
          >
            <UserCircle className="w-4 h-4 text-emerald-400" />
            <span className="hidden sm:inline max-w-[120px] truncate">{user.email?.split('@')[0]}</span>
          </button>
        ) : (
          <button
            onClick={onOpenAuthModal}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-brand-500/15 hover:bg-brand-500/25 text-brand-300 border border-brand-500/30 transition-colors"
          >
            <LogIn className="w-3.5 h-3.5" />
            <span>Sign In</span>
          </button>
        )}

        {/* Activity & Pipeline Logs */}
        <button
          onClick={onOpenLogsModal}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs text-charcoal-300 hover:text-white bg-charcoal-850 hover:bg-charcoal-800 border border-charcoal-750 relative transition-colors"
          title="View Live Action & Pipeline Logs"
        >
          <Terminal className={`w-3.5 h-3.5 ${hasLogError ? 'text-rose-400' : 'text-brand-400'}`} />
          <span className="hidden sm:inline font-mono">Logs</span>
          {logCount > 0 && (
            <span className={`text-[10px] font-mono px-1.5 py-0.2 rounded-full ${hasLogError ? 'bg-rose-500/20 text-rose-300' : 'bg-charcoal-700 text-charcoal-200'}`}>
              {logCount}
            </span>
          )}
        </button>

        {/* New Project CTA */}
        <Button
          size="sm"
          onClick={onNewProjectClick}
          leftIcon={<Plus className="w-4 h-4" />}
          className="shadow-glow-sm"
        >
          <span className="hidden xs:inline">New Project</span>
          <span className="xs:hidden">Create</span>
        </Button>
      </div>
    </header>
  );
};
