import React from 'react';
import { cn } from '../../utils/cn';

export interface ProgressBarProps {
  value: number; // 0 to 100
  max?: number;
  className?: string;
  showLabel?: boolean;
  size?: 'sm' | 'md' | 'lg';
  variant?: 'brand' | 'success' | 'warning';
}

export const ProgressBar: React.FC<ProgressBarProps> = ({
  value,
  max = 100,
  className,
  showLabel = false,
  size = 'md',
  variant = 'brand'
}) => {
  const percentage = Math.min(Math.max(Math.round((value / max) * 100), 0), 100);

  const heights = {
    sm: 'h-1.5',
    md: 'h-2.5',
    lg: 'h-4'
  };

  const gradients = {
    brand: 'bg-gradient-to-r from-brand-600 to-brand-400 shadow-[0_0_12px_rgba(139,92,246,0.5)]',
    success: 'bg-gradient-to-r from-emerald-600 to-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.5)]',
    warning: 'bg-gradient-to-r from-amber-600 to-amber-400 shadow-[0_0_12px_rgba(251,191,36,0.5)]'
  };

  return (
    <div className={cn('w-full space-y-1.5', className)}>
      {showLabel && (
        <div className="flex justify-between items-center text-xs text-charcoal-400">
          <span>Progress</span>
          <span className="font-mono font-medium text-white">{percentage}%</span>
        </div>
      )}
      <div className={cn('w-full bg-charcoal-800 rounded-full overflow-hidden p-0.5 border border-charcoal-700/60', heights[size])}>
        <div
          className={cn('h-full rounded-full transition-all duration-300 ease-out', gradients[variant])}
          style={{ width: `${percentage}%` }}
        />
      </div>
    </div>
  );
};
