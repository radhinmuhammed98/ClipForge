import React from 'react';
import { CaptionPresetId } from '../../types';
import { cn } from '../../utils/cn';
import { Sparkles, Check } from 'lucide-react';

export interface CaptionStyleSelectorProps {
  value: CaptionPresetId;
  onChange: (preset: CaptionPresetId) => void;
}

export const CaptionStyleSelector: React.FC<CaptionStyleSelectorProps> = ({
  value,
  onChange,
}) => {
  const presets: {
    id: CaptionPresetId;
    name: string;
    description: string;
    sampleText: { regular: string; highlighted: string; trailing: string };
    highlightStyle: string;
    containerStyle: string;
  }[] = [
    {
      id: 'hormozi',
      name: 'Hormozi Pop',
      description: 'Bold uppercase with vibrant yellow & emerald emphasis keywords.',
      sampleText: {
        regular: 'THIS ONE',
        highlighted: 'SECRET',
        trailing: 'CHANGED MY BUSINESS',
      },
      highlightStyle: 'text-amber-300 font-extrabold uppercase scale-105 inline-block drop-shadow-[0_2px_8px_rgba(252,211,77,0.6)]',
      containerStyle: 'font-sans font-black text-white text-center',
    },
    {
      id: 'hyper_glow',
      name: 'Hyper Glow',
      description: 'Futuristic purple & cyan neon glow with smooth word fades.',
      sampleText: {
        regular: 'We built a',
        highlighted: 'revolutionary',
        trailing: 'AI model today',
      },
      highlightStyle: 'text-brand-300 font-bold drop-shadow-[0_0_12px_rgba(167,139,250,0.9)] underline decoration-brand-400',
      containerStyle: 'font-sans font-semibold text-white text-center',
    },
    {
      id: 'karaoke_pop',
      name: 'Karaoke Wave',
      description: 'Active word bounce tracking speaker rhythm in real-time.',
      sampleText: {
        regular: 'Never sacrifice',
        highlighted: 'customer',
        trailing: 'retention for hype',
      },
      highlightStyle: 'bg-emerald-500 text-charcoal-950 px-1.5 py-0.5 rounded-md font-bold shadow-sm',
      containerStyle: 'font-sans font-medium text-white text-center',
    },
    {
      id: 'minimalist',
      name: 'Minimal Clean',
      description: 'Subtle translucent badge with crisp high-legibility typography.',
      sampleText: {
        regular: 'Clarity is the',
        highlighted: 'ultimate superpower',
        trailing: '',
      },
      highlightStyle: 'text-brand-300 font-medium',
      containerStyle: 'font-mono text-xs text-charcoal-200 bg-charcoal-950/80 px-2 py-1 rounded border border-charcoal-700',
    },
  ];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <label className="text-sm font-semibold text-white flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-brand-400" />
          <span>Animated Caption Style</span>
        </label>
        <span className="text-xs text-charcoal-400">
          Rendered via Cloud FFmpeg subtitle filter
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {presets.map((preset) => {
          const isSelected = value === preset.id;

          return (
            <div
              key={preset.id}
              onClick={() => onChange(preset.id)}
              className={cn(
                'p-3.5 rounded-xl border transition-all cursor-pointer flex flex-col justify-between group',
                isSelected
                  ? 'bg-brand-500/10 border-brand-500 shadow-glow-sm ring-1 ring-brand-500/30'
                  : 'bg-charcoal-900 border-charcoal-800 hover:border-charcoal-700 hover:bg-charcoal-850/60'
              )}
            >
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-semibold text-white group-hover:text-brand-200 transition-colors">
                    {preset.name}
                  </span>
                  <div
                    className={cn(
                      'w-4 h-4 rounded-full border flex items-center justify-center transition-all',
                      isSelected
                        ? 'border-brand-500 bg-brand-500 text-white'
                        : 'border-charcoal-700 bg-charcoal-800'
                    )}
                  >
                    {isSelected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                  </div>
                </div>

                {/* Animated Caption Visual Simulator */}
                <div className="h-20 rounded-lg bg-charcoal-950 border border-charcoal-800/80 flex items-center justify-center p-2 mb-2">
                  <div className={preset.containerStyle}>
                    <span className="text-charcoal-300 mr-1 text-[11px]">
                      {preset.sampleText.regular}
                    </span>
                    <span className={preset.highlightStyle}>
                      {preset.sampleText.highlighted}
                    </span>
                    <span className="text-charcoal-300 ml-1 text-[11px]">
                      {preset.sampleText.trailing}
                    </span>
                  </div>
                </div>

                <p className="text-[11px] text-charcoal-400 leading-tight">
                  {preset.description}
                </p>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
