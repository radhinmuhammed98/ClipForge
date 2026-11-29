import React from 'react';
import {
  LayoutDashboard,
  PlusCircle,
  Film,
  FolderGit2,
  Settings,
  Server,
  HardDrive,
  Sparkles,
  ChevronRight,
  LogOut,
  LogIn,
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { useAuth } from '../../contexts/AuthContext';
import { formatFileSize } from '../../utils/formatters';
import { WorkerHealthSummary } from '../../types';

export interface SidebarProps {
  currentPath: string;
  onNavigate: (path: string) => void;
  className?: string;
  onCloseMobile?: () => void;
  onOpenAuthModal?: () => void;
  projectCount?: number;
  clipCount?: number;
  totalStorageBytes?: number;
  workerHealth?: WorkerHealthSummary;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentPath,
  onNavigate,
  className,
  onCloseMobile,
  onOpenAuthModal,
  projectCount = 0,
  clipCount = 0,
  totalStorageBytes = 0,
  workerHealth,
}) => {
  const { user, profile, isConfigured, signOut } = useAuth();

  const navItems = [
    {
      id: 'dashboard',
      label: 'Dashboard',
      icon: LayoutDashboard,
      description: 'Overview & pipeline stats',
    },
    {
      id: 'new-project',
      label: 'New Project',
      icon: PlusCircle,
      description: 'Upload or paste video URL',
      highlight: true,
    },
    {
      id: 'my-clips',
      label: 'My Clips',
      icon: Film,
      description: 'Generated vertical shorts',
      badge: String(clipCount),
    },
    {
      id: 'projects',
      label: 'Projects',
      icon: FolderGit2,
      description: 'Raw videos & repositories',
      badge: String(projectCount),
    },
    {
      id: 'settings',
      label: 'Settings',
      icon: Settings,
      description: 'Cloud storage & workflows',
    },
  ];

  const handleItemClick = (id: string) => {
    onNavigate(id);
    if (onCloseMobile) {
      onCloseMobile();
    }
  };

  const displayName = profile?.fullName || user?.email?.split('@')[0] || (isConfigured ? 'Guest User' : 'Alex Vance');
  const displayEmail = user?.email || (isConfigured ? 'Not signed in' : 'alex@creatorfoundry.io');
  const initials = displayName
    .split(' ')
    .map((n) => n[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  return (
    <aside
      className={cn(
        'w-64 bg-charcoal-900 border-r border-charcoal-800 flex flex-col h-full select-none justify-between shrink-0',
        className
      )}
    >
      {/* Top Branding */}
      <div>
        <div className="h-16 px-5 flex items-center justify-between border-b border-charcoal-800">
          <div
            onClick={() => handleItemClick('dashboard')}
            className="flex items-center gap-3 cursor-pointer group"
          >
            <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-brand-700 via-brand-600 to-brand-400 flex items-center justify-center shadow-glow-sm group-hover:shadow-glow transition-all">
              <Sparkles className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <span className="font-bold text-base tracking-tight text-white font-sans">
                  ClipForge
                </span>
                <span className="text-[10px] uppercase font-mono font-bold bg-brand-500/20 text-brand-300 px-1.5 py-0.5 rounded border border-brand-500/30">
                  {isConfigured ? 'Supabase' : 'Cloud'}
                </span>
              </div>
              <p className="text-[10px] text-charcoal-400 font-mono tracking-wider">
                AI Video Studio
              </p>
            </div>
          </div>
        </div>

        {/* Navigation list */}
        <div className="p-3 space-y-1">
          <div className="px-3 py-2 text-[11px] font-semibold tracking-wider text-charcoal-500 uppercase font-mono">
            Platform Menu
          </div>
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = currentPath === item.id;
            return (
              <button
                key={item.id}
                onClick={() => handleItemClick(item.id)}
                className={cn(
                  'w-full flex items-center justify-between px-3.5 py-2.5 rounded-lg text-sm font-medium transition-all group text-left',
                  isActive
                    ? 'bg-brand-500/15 text-white border border-brand-500/30 shadow-glow-sm'
                    : 'text-charcoal-400 hover:text-charcoal-100 hover:bg-charcoal-800/70 border border-transparent',
                  item.highlight && !isActive && 'text-brand-300 hover:text-brand-200'
                )}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <Icon
                    className={cn(
                      'w-4 h-4 shrink-0 transition-transform group-hover:scale-110',
                      isActive ? 'text-brand-400' : 'text-charcoal-400 group-hover:text-charcoal-200',
                      item.highlight && !isActive && 'text-brand-400'
                    )}
                  />
                  <span className="truncate">{item.label}</span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {item.badge && (
                    <span
                      className={cn(
                        'text-[10px] font-mono px-1.5 py-0.5 rounded-md font-semibold',
                        isActive
                          ? 'bg-brand-500/30 text-brand-200'
                          : 'bg-charcoal-800 text-charcoal-400 group-hover:text-charcoal-300'
                      )}
                    >
                      {item.badge}
                    </span>
                  )}
                  {isActive && <ChevronRight className="w-3.5 h-3.5 text-brand-400" />}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Cloud Architecture status & User Profile Footer */}
      <div className="p-3 space-y-3 border-t border-charcoal-800 bg-charcoal-950/40">
        {/* Live Worker Health Telemetry */}
        <div className="bg-charcoal-850 border border-charcoal-800/80 rounded-lg p-3 text-xs space-y-2">
          <div className="flex items-center justify-between text-charcoal-300">
            <span className="flex items-center gap-1.5 font-medium text-[11px]">
              <Server className={`w-3.5 h-3.5 ${
                workerHealth?.status === 'online'
                  ? 'text-emerald-400'
                  : workerHealth?.status === 'unavailable'
                  ? 'text-rose-400'
                  : 'text-charcoal-400'
              }`} />
              Cloud Workers
            </span>
            {workerHealth?.status === 'online' ? (
              <span className="flex items-center gap-1 text-[10px] text-emerald-400 font-mono">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                Online
              </span>
            ) : workerHealth?.status === 'unavailable' ? (
              <span className="flex items-center gap-1 text-[10px] text-rose-400 font-mono">
                <span className="w-1.5 h-1.5 rounded-full bg-rose-400" />
                Unavailable
              </span>
            ) : (
              <span className="flex items-center gap-1 text-[10px] text-charcoal-400 font-mono">
                <span className="w-1.5 h-1.5 rounded-full bg-charcoal-500" />
                Status Unknown
              </span>
            )}
          </div>
          <div className="flex items-center justify-between text-[11px] text-charcoal-400 pt-1 border-t border-charcoal-800">
            <span className="flex items-center gap-1">
              <HardDrive className="w-3 h-3 text-brand-400" />
              Storage Used
            </span>
            <span className="font-mono text-charcoal-300">
              {formatFileSize(totalStorageBytes)}
            </span>
          </div>
        </div>

        {/* User Card */}
        <div className="flex items-center justify-between px-2 py-1.5 rounded-lg bg-charcoal-900 border border-charcoal-800/80">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-full bg-gradient-to-br from-violet-600 to-indigo-800 flex items-center justify-center font-semibold text-xs text-white border border-brand-400/40 shrink-0">
              {initials}
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-charcoal-200 truncate">{displayName}</p>
              <div className="flex items-center gap-1 text-[10px] text-charcoal-400 truncate">
                <span className="truncate">{displayEmail}</span>
              </div>
            </div>
          </div>

          <div>
            {user ? (
              <button
                onClick={() => signOut()}
                className="p-1.5 rounded-md text-charcoal-400 hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                title="Sign Out"
              >
                <LogOut className="w-4 h-4" />
              </button>
            ) : (
              <button
                onClick={onOpenAuthModal}
                className="p-1.5 rounded-md text-brand-400 hover:text-brand-300 hover:bg-brand-500/10 transition-colors"
                title="Sign In / Register"
              >
                <LogIn className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
};
