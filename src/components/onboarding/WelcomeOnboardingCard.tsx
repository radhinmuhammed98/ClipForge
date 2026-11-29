import React from 'react';
import { Card } from '../common/Card';
import { Button } from '../common/Button';
import { ByokKeyStatus } from '../../types';
import { Key, CheckCircle2, ArrowRight, ExternalLink, Sparkles, Shield } from 'lucide-react';

export interface WelcomeOnboardingCardProps {
  userName?: string;
  byok?: ByokKeyStatus | null;
  hasProjects: boolean;
  onConfigureKey: () => void;
  onCreateProject: () => void;
}

export const WelcomeOnboardingCard: React.FC<WelcomeOnboardingCardProps> = ({
  userName,
  byok,
  hasProjects,
  onConfigureKey,
  onCreateProject,
}) => {
  const keyValid = Boolean(byok?.configured && byok?.status === 'valid');

  if (keyValid && hasProjects) {
    return null;
  }

  return (
    <Card className="p-6 bg-gradient-to-br from-charcoal-900 via-charcoal-900 to-brand-950/30 border-brand-500/30 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-charcoal-800 pb-4">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-1.5 text-[11px] font-mono uppercase text-brand-300 bg-brand-500/15 px-2.5 py-0.5 rounded-full border border-brand-500/30">
            <Sparkles className="w-3 h-3" />
            <span>Welcome to ClipForge BYOK</span>
          </div>
          <h2 className="text-lg font-bold text-white">
            {userName ? `Welcome, ${userName} — Finish Setup in 2 Steps` : 'Get Started with ClipForge BYOK'}
          </h2>
          <p className="text-xs text-charcoal-300 max-w-2xl leading-relaxed">
            ClipForge runs on a <strong>Bring Your Own Key (BYOK)</strong> model: you connect your own Google Gemini API key so your video analysis runs directly on your own Google quota and billing, isolated from all other users.
          </p>
        </div>

        <a
          href="https://aistudio.google.com/apikey"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-brand-300 hover:text-brand-200 bg-charcoal-950/80 border border-charcoal-700 hover:border-brand-500/40 px-3 py-2 rounded-lg shrink-0 transition-colors"
        >
          <span>Get Gemini Key (Google AI Studio)</span>
          <ExternalLink className="w-3.5 h-3.5" />
        </a>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
        <div className="p-4 rounded-xl bg-charcoal-950/70 border border-emerald-500/30 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[10px] uppercase text-emerald-400 font-semibold">Step 1</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          </div>
          <p className="font-semibold text-white">Account Ready</p>
          <p className="text-charcoal-400 text-[11px]">Private storage & free-tier compute quota provisioned.</p>
        </div>

        <div
          className={`p-4 rounded-xl border space-y-2 ${
            keyValid
              ? 'bg-charcoal-950/70 border-emerald-500/30'
              : 'bg-brand-500/10 border-brand-500/40'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className={`font-mono text-[10px] uppercase font-semibold ${keyValid ? 'text-emerald-400' : 'text-brand-300'}`}>
              Step 2
            </span>
            {keyValid ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            ) : (
              <Key className="w-4 h-4 text-brand-400" />
            )}
          </div>
          <p className="font-semibold text-white">
            {keyValid ? `Gemini Connected (${byok?.maskedHint})` : 'Add Your Gemini API Key'}
          </p>
          <p className="text-charcoal-400 text-[11px]">
            {keyValid
              ? 'Encrypted at rest with AES-256-GCM on ClipForge servers.'
              : 'Stored encrypted server-side; Google API usage bills directly to your Google account.'}
          </p>
          {!keyValid && (
            <Button
              size="sm"
              variant="primary"
              onClick={onConfigureKey}
              rightIcon={<ArrowRight className="w-3.5 h-3.5" />}
            >
              Configure Gemini Key
            </Button>
          )}
        </div>

        <div
          className={`p-4 rounded-xl border space-y-2 ${
            hasProjects
              ? 'bg-charcoal-950/70 border-emerald-500/30'
              : 'bg-charcoal-950/70 border-charcoal-800'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className={`font-mono text-[10px] uppercase font-semibold ${hasProjects ? 'text-emerald-400' : 'text-charcoal-400'}`}>
              Step 3
            </span>
            <Shield className="w-4 h-4 text-charcoal-400" />
          </div>
          <p className="font-semibold text-white">Upload First Video</p>
          <p className="text-charcoal-400 text-[11px]">
            Upload an MP4 or paste a link to generate & render captioned 9:16 shorts.
          </p>
          <Button
            size="sm"
            variant={keyValid ? 'primary' : 'outline'}
            onClick={onCreateProject}
            rightIcon={<ArrowRight className="w-3.5 h-3.5" />}
          >
            New Project
          </Button>
        </div>
      </div>
    </Card>
  );
};
