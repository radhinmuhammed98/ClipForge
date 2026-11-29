import React from 'react';
import { Card } from '../common/Card';
import { cn } from '../../utils/cn';

export interface StatWidgetProps {
  label: string;
  value: string | number;
  change?: string;
  changeType?: 'positive' | 'neutral' | 'negative';
  icon: React.ReactNode;
  hint?: string;
  className?: string;
}

export const StatWidget: React.FC<StatWidgetProps> = ({
  label,
  value,
  change,
  changeType = 'positive',
  icon,
  hint,
  className,
}) => {
  return (
    <Card className={cn('bg-charcoal-900 border-charcoal-800 p-5 flex flex-col justify-between hover:border-charcoal-700/80 transition-all', className)}>
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs font-medium text-charcoal-400 tracking-wide">{label}</p>
          <h3 className="text-2xl sm:text-3xl font-extrabold text-white mt-1 font-sans tracking-tight">
            {value}
          </h3>
        </div>
        <div className="w-10 h-10 rounded-xl bg-charcoal-800/80 border border-charcoal-700/70 flex items-center justify-center text-brand-400 shrink-0 shadow-inner">
          {icon}
        </div>
      </div>

      <div className="mt-4 pt-3 border-t border-charcoal-800/80 flex items-center justify-between text-xs">
        {change ? (
          <span
            className={cn(
              'font-mono font-medium',
              changeType === 'positive' && 'text-emerald-400',
              changeType === 'negative' && 'text-rose-400',
              changeType === 'neutral' && 'text-charcoal-400'
            )}
          >
            {change}
          </span>
        ) : (
          <span className="text-charcoal-500 text-[11px]">Realtime aggregate</span>
        )}
        {hint && <span className="text-charcoal-400 text-[11px] font-mono">{hint}</span>}
      </div>
    </Card>
  );
};
