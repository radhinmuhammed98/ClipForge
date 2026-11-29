import React from 'react';
import { Card } from '../common/Card';
import { ProgressBar } from '../common/ProgressBar';
import { ByokAndUsageSummary } from '../../types';
import { formatDuration, formatFileSize } from '../../utils/formatters';
import { Gauge, HardDrive, Sparkles, Film, Layers } from 'lucide-react';

export interface UsageQuotaPanelProps {
  summary: ByokAndUsageSummary | null;
}

export const UsageQuotaPanel: React.FC<UsageQuotaPanelProps> = ({ summary }) => {
  if (!summary) return null;

  const { entitlements, usage } = summary;
  const storagePct = Math.min(100, Math.round((usage.total_storage_bytes / Math.max(1, entitlements.max_storage_bytes)) * 100));
  const aiDailyPct = Math.min(100, Math.round((usage.ai_jobs_submitted_today / Math.max(1, entitlements.max_ai_jobs_per_day)) * 100));
  const renderDailyPct = Math.min(100, Math.round((usage.rendered_clips_today / Math.max(1, entitlements.max_renders_per_day)) * 100));

  return (
    <Card className="p-5 bg-charcoal-900 border-charcoal-800 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-charcoal-800 pb-3">
        <div className="flex items-center gap-2">
          <Gauge className="w-4 h-4 text-brand-400" />
          <h3 className="text-sm font-bold text-white uppercase tracking-wider font-mono">
            Infrastructure Usage &amp; Plan Quotas
          </h3>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-brand-500/15 text-brand-300 border border-brand-500/30 font-semibold">
            {entitlements.plan_tier} Plan (BYOK)
          </span>
          <span className="text-[11px] text-charcoal-400">
            Resets daily ({usage.period_start})
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        <div className="p-3.5 rounded-xl bg-charcoal-950/70 border border-charcoal-800 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-charcoal-300 font-medium flex items-center gap-1.5">
              <HardDrive className="w-3.5 h-3.5 text-emerald-400" />
              Cloud Storage
            </span>
            <span className="font-mono text-white">
              {formatFileSize(usage.total_storage_bytes)} / {formatFileSize(entitlements.max_storage_bytes)}
            </span>
          </div>
          <ProgressBar value={storagePct} size="sm" variant={storagePct > 85 ? 'warning' : 'success'} />
          <p className="text-[10px] text-charcoal-400 font-mono">
            {usage.uploaded_video_count} uploaded video(s) • Max {formatFileSize(entitlements.max_upload_size_bytes)}/file
          </p>
        </div>

        <div className="p-3.5 rounded-xl bg-charcoal-950/70 border border-charcoal-800 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-charcoal-300 font-medium flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-brand-400" />
              Daily AI Analyses
            </span>
            <span className="font-mono text-white">
              {usage.ai_jobs_submitted_today} / {entitlements.max_ai_jobs_per_day} today
            </span>
          </div>
          <ProgressBar value={aiDailyPct} size="sm" variant={aiDailyPct > 85 ? 'warning' : 'brand'} />
          <p className="text-[10px] text-charcoal-400 font-mono">
            {usage.ai_analyses_succeeded} completed ({usage.ai_jobs_submitted_total} total) • Google API billed to your key
          </p>
        </div>

        <div className="p-3.5 rounded-xl bg-charcoal-950/70 border border-charcoal-800 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-charcoal-300 font-medium flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5 text-amber-400" />
              Daily FFmpeg Renders
            </span>
            <span className="font-mono text-white">
              {usage.rendered_clips_today} / {entitlements.max_renders_per_day} today
            </span>
          </div>
          <ProgressBar value={renderDailyPct} size="sm" variant={renderDailyPct > 85 ? 'warning' : 'brand'} />
          <p className="text-[10px] text-charcoal-400 font-mono">
            {usage.rendered_clips_total} rendered • {formatDuration(Math.round(usage.total_rendered_duration_seconds || 0))} total output
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-charcoal-400 pt-1">
        <span className="flex items-center gap-1.5">
          <Layers className="w-3.5 h-3.5 text-brand-400" />
          Concurrent queue slots in use: <strong className="text-white font-mono">{usage.active_concurrent_jobs} / {entitlements.max_concurrent_jobs}</strong>
        </span>
        <span className="font-mono text-charcoal-500">
          Max render length: {entitlements.max_render_duration_seconds}s/clip
        </span>
      </div>
    </Card>
  );
};
