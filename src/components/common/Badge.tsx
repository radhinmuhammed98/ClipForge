import React from 'react';
import { cn } from '../../utils/cn';
import { ProjectStatus } from '../../types';

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant?: 'default' | 'brand' | 'success' | 'warning' | 'error' | 'outline';
  size?: 'sm' | 'md';
  dot?: boolean;
}

export const Badge: React.FC<BadgeProps> = ({
  className,
  children,
  variant = 'default',
  size = 'md',
  dot = false,
  ...props
}) => {
  const baseStyles = 'inline-flex items-center font-medium rounded-full';

  const variants = {
    default: 'bg-charcoal-800 text-charcoal-300 border border-charcoal-700/60',
    brand: 'bg-brand-500/15 text-brand-300 border border-brand-500/30',
    success: 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30',
    warning: 'bg-amber-500/15 text-amber-300 border border-amber-500/30',
    error: 'bg-rose-500/15 text-rose-400 border border-rose-500/30',
    outline: 'bg-transparent text-charcoal-300 border border-charcoal-700',
  };

  const sizes = {
    sm: 'text-[11px] px-2 py-0.5 gap-1',
    md: 'text-xs px-2.5 py-1 gap-1.5',
  };

  const dotColors = {
    default: 'bg-charcoal-400',
    brand: 'bg-brand-400 shadow-[0_0_6px_rgba(139,92,246,0.8)]',
    success: 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.8)]',
    warning: 'bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.8)]',
    error: 'bg-rose-400 shadow-[0_0_6px_rgba(244,63,94,0.8)]',
    outline: 'bg-charcoal-400',
  };

  return (
    <span className={cn(baseStyles, variants[variant], sizes[size], className)} {...props}>
      {dot && <span className={cn('w-1.5 h-1.5 rounded-full shrink-0', dotColors[variant])} />}
      {children}
    </span>
  );
};

export const StatusBadge: React.FC<{ status: ProjectStatus; className?: string }> = ({
  status,
  className,
}) => {
  switch (status) {
    case 'completed':
      return (
        <Badge variant="success" dot className={className}>
          Ready & Completed
        </Badge>
      );
    case 'ready_for_review':
      return (
        <Badge variant="brand" dot className={className}>
          Ready for Review
        </Badge>
      );
    case 'rendering':
      return (
        <Badge variant="warning" dot className={className}>
          Rendering (Cloud FFmpeg)
        </Badge>
      );
    case 'analyzing':
      return (
        <Badge variant="brand" dot className={className}>
          Analyzing (Gemini AI)
        </Badge>
      );
    case 'queued':
      return (
        <Badge variant="warning" dot className={className}>
          Cloud Queue
        </Badge>
      );
    case 'pending_upload':
      return (
        <Badge variant="outline" dot className={className}>
          Pending Upload
        </Badge>
      );
    case 'draft':
      return (
        <Badge variant="default" dot className={className}>
          Draft Project
        </Badge>
      );
    case 'failed':
      return (
        <Badge variant="error" dot className={className}>
          Failed
        </Badge>
      );
    default:
      return (
        <Badge variant="default" className={className}>
          {status}
        </Badge>
      );
  }
};
