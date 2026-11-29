import React from 'react';
import { WorkflowType } from '../../types';
import { cn } from '../../utils/cn';
import { Zap, Eye, Check, Cpu, CheckCircle } from 'lucide-react';

export interface WorkflowSelectorProps {
  value: WorkflowType;
  onChange: (workflow: WorkflowType) => void;
}

export const WorkflowSelector: React.FC<WorkflowSelectorProps> = ({
  value,
  onChange,
}) => {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <label className="text-sm font-semibold text-white">
          Processing Workflow
        </label>
        <span className="text-xs text-charcoal-400">
          Decide how Cloud AI delivers finished moments
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Option 1: Review Before Rendering */}
        <div
          onClick={() => onChange('review_first')}
          className={cn(
            'p-4 rounded-xl border transition-all cursor-pointer flex flex-col justify-between relative group',
            value === 'review_first'
              ? 'bg-brand-500/10 border-brand-500 shadow-glow-sm'
              : 'bg-charcoal-900 border-charcoal-800 hover:border-charcoal-700 hover:bg-charcoal-850/70'
          )}
        >
          <div className="absolute top-3 right-3">
            <div
              className={cn(
                'w-5 h-5 rounded-full border flex items-center justify-center transition-all',
                value === 'review_first'
                  ? 'border-brand-500 bg-brand-500 text-white'
                  : 'border-charcoal-700 bg-charcoal-800'
              )}
            >
              {value === 'review_first' && <Check className="w-3 h-3 stroke-[3]" />}
            </div>
          </div>

          <div>
            <div className="w-10 h-10 rounded-lg bg-charcoal-800 border border-charcoal-700 flex items-center justify-center text-brand-400 mb-3 group-hover:scale-105 transition-transform">
              <Eye className="w-5 h-5" />
            </div>

            <div className="flex items-center gap-2">
              <h4 className="text-sm font-semibold text-white group-hover:text-brand-200 transition-colors">
                Review Before Rendering
              </h4>
              <span className="text-[10px] font-mono uppercase bg-brand-500/20 text-brand-300 px-1.5 py-0.5 rounded border border-brand-500/30">
                Recommended
              </span>
            </div>

            <p className="text-xs text-charcoal-400 mt-1 leading-relaxed">
              Cloud AI scans transcript & calculates hook scores. You can curate clips, fine-tune caption text, and crop bounding boxes before FFmpeg renders.
            </p>
          </div>

          <div className="mt-4 pt-3 border-t border-charcoal-800/80 space-y-1.5 text-[11px] text-charcoal-300">
            <div className="flex items-center gap-1.5">
              <CheckCircle className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>Full control over viral timestamps and hook titles</span>
            </div>
            <div className="flex items-center gap-1.5">
              <CheckCircle className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>Avoids wasting GPU render credits on unselected clips</span>
            </div>
          </div>
        </div>

        {/* Option 2: Auto-Clip & Full Render */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => onChange('auto_render')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onChange('auto_render');
            }
          }}
          className={cn(
            'p-4 rounded-xl border transition-all cursor-pointer flex flex-col justify-between relative group',
            value === 'auto_render'
              ? 'bg-brand-500/10 border-brand-500 shadow-glow-sm'
              : 'bg-charcoal-900 border-charcoal-800 hover:border-charcoal-700 hover:bg-charcoal-850/70'
          )}
        >
          <div className="absolute top-3 right-3">
            <div
              className={cn(
                'w-5 h-5 rounded-full border flex items-center justify-center transition-all',
                value === 'auto_render'
                  ? 'border-brand-500 bg-brand-500 text-white'
                  : 'border-charcoal-700 bg-charcoal-800'
              )}
            >
              {value === 'auto_render' && <Check className="w-3 h-3 stroke-[3]" />}
            </div>
          </div>

          <div>
            <div className="w-10 h-10 rounded-lg bg-charcoal-800 border border-charcoal-700 flex items-center justify-center text-brand-400 mb-3 group-hover:scale-105 transition-transform">
              <Zap className="w-5 h-5" />
            </div>

            <div className="flex items-center gap-2">
              <h4 className="text-sm font-semibold text-white group-hover:text-brand-200 transition-colors">
                Auto-Clip &amp; Full Render
              </h4>
              <span className="text-[10px] font-mono uppercase bg-emerald-500/15 text-emerald-300 px-1.5 py-0.5 rounded border border-emerald-500/30">
                Full Auto
              </span>
            </div>

            <p className="text-xs text-charcoal-400 mt-1 leading-relaxed">
              Cloud AI discovers top viral hooks and automatically queues cloud FFmpeg renders into vertical MP4s within your account quota.
            </p>
          </div>

          <div className="mt-4 pt-3 border-t border-charcoal-800/80 space-y-1.5 text-[11px] text-charcoal-300">
            <div className="flex items-center gap-1.5">
              <CheckCircle className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>Hands-free pipeline from AI discovery to exported MP4s</span>
            </div>
            <div className="flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-brand-400 shrink-0" />
              <span>Respects plan daily render &amp; storage quotas automatically</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
