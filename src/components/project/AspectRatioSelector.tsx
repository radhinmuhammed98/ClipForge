import React from 'react';
import { AspectRatio } from '../../types';
import { cn } from '../../utils/cn';
import { Smartphone, Square, Monitor, Check } from 'lucide-react';

export interface AspectRatioSelectorProps {
  value: AspectRatio;
  onChange: (ratio: AspectRatio) => void;
}

export const AspectRatioSelector: React.FC<AspectRatioSelectorProps> = ({
  value,
  onChange,
}) => {
  const options: {
    ratio: AspectRatio;
    name: string;
    description: string;
    platforms: string;
    icon: React.ComponentType<{ className?: string }>;
    frameClass: string;
    recommended?: boolean;
  }[] = [
    {
      ratio: '9:16',
      name: 'Vertical 9:16',
      description: 'AI auto-reframing & smart speaker tracking',
      platforms: 'TikTok • YouTube Shorts • Instagram Reels',
      icon: Smartphone,
      frameClass: 'w-7 h-12',
      recommended: true,
    },
    {
      ratio: '1:1',
      name: 'Square 1:1',
      description: 'Balanced square framing with top/bottom captions',
      platforms: 'LinkedIn Feed • Instagram Post • Twitter/X',
      icon: Square,
      frameClass: 'w-10 h-10',
    },
    {
      ratio: '16:9',
      name: 'Landscape 16:9',
      description: 'Standard widescreen presentation for highlights',
      platforms: 'YouTube • Vimeo • Website Embeds',
      icon: Monitor,
      frameClass: 'w-12 h-7',
    },
  ];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <label className="text-sm font-semibold text-white flex items-center gap-2">
          <span>Output Aspect Ratio</span>
          <span className="text-[11px] font-normal text-charcoal-400">
            (Vertical 9:16 is optimized for short-form virality)
          </span>
        </label>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {options.map((opt) => {
          const isSelected = value === opt.ratio;
          const Icon = opt.icon;

          return (
            <div
              key={opt.ratio}
              onClick={() => onChange(opt.ratio)}
              className={cn(
                'relative p-4 rounded-xl border transition-all cursor-pointer flex flex-col justify-between group',
                isSelected
                  ? 'bg-brand-500/10 border-brand-500 shadow-glow-sm'
                  : 'bg-charcoal-900 border-charcoal-800 hover:border-charcoal-700 hover:bg-charcoal-850/70'
              )}
            >
              {opt.recommended && (
                <div className="absolute -top-2.5 right-3 bg-gradient-to-r from-brand-600 to-brand-500 text-white text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full shadow-sm border border-brand-400/30">
                  Recommended
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-3">
                  {/* Miniature Visual Aspect Ratio Frame */}
                  <div className="w-14 h-14 rounded-lg bg-charcoal-850 border border-charcoal-750 flex items-center justify-center p-1">
                    <div
                      className={cn(
                        'border-2 rounded transition-all flex items-center justify-center',
                        opt.frameClass,
                        isSelected
                          ? 'border-brand-400 bg-brand-500/20'
                          : 'border-charcoal-600 bg-charcoal-800 group-hover:border-charcoal-500'
                      )}
                    >
                      <Icon
                        className={cn(
                          'w-3 h-3',
                          isSelected ? 'text-brand-300' : 'text-charcoal-500'
                        )}
                      />
                    </div>
                  </div>

                  {/* Radio checkmark */}
                  <div
                    className={cn(
                      'w-5 h-5 rounded-full border flex items-center justify-center transition-all',
                      isSelected
                        ? 'border-brand-500 bg-brand-500 text-white'
                        : 'border-charcoal-700 bg-charcoal-800'
                    )}
                  >
                    {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                  </div>
                </div>

                <h4 className="text-sm font-semibold text-white group-hover:text-brand-200 transition-colors">
                  {opt.name}
                </h4>
                <p className="text-xs text-charcoal-400 mt-1 leading-relaxed">
                  {opt.description}
                </p>
              </div>

              <div className="mt-3 pt-3 border-t border-charcoal-800/80">
                <span className="text-[11px] text-charcoal-500 font-mono">
                  {opt.platforms}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
