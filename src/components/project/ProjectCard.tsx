import React from 'react';
import { Project } from '../../types';
import { Card } from '../common/Card';
import { StatusBadge } from '../common/Badge';
import { Button } from '../common/Button';
import { formatDuration, formatRelativeTime } from '../../utils/formatters';
import {
  Film,
  Play,
  Clock,
  Layers,
  Trash2,
  Sparkles,
  Smartphone,
  Youtube,
  Upload,
  HardDrive,
  CheckCircle2,
  Loader2,
} from 'lucide-react';

export interface ProjectCardProps {
  project: Project;
  onOpenProject?: (project: Project) => void;
  onDeleteProject?: (id: string) => void;
}

export const ProjectCard: React.FC<ProjectCardProps> = ({
  project,
  onOpenProject,
  onDeleteProject,
}) => {
  const isUrlSource = project.source.type === 'url';

  return (
    <Card className="flex flex-col justify-between overflow-hidden group hover:border-charcoal-700 hover:shadow-glow-sm transition-all duration-200 p-0 bg-charcoal-900">
      <div>
        {/* Thumbnail Preview Header */}
        <div className="relative aspect-video w-full bg-charcoal-950 overflow-hidden border-b border-charcoal-800">
          {project.source.thumbnailUrl ? (
            <img
              src={project.source.thumbnailUrl}
              alt={project.title}
              className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300 opacity-80 group-hover:opacity-100"
            />
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-charcoal-900 via-charcoal-850 to-charcoal-800 text-charcoal-500">
              <Film className="w-10 h-10 mb-1 text-charcoal-600" />
              <span className="text-xs font-mono">Video Master</span>
            </div>
          )}

          {/* Duration Badge */}
          {project.sourceDurationSeconds && (
            <div className="absolute bottom-2.5 right-2.5 bg-charcoal-950/90 backdrop-blur-sm text-white font-mono text-[11px] px-2 py-0.5 rounded-md border border-charcoal-700 flex items-center gap-1">
              <Clock className="w-3 h-3 text-brand-400" />
              <span>{formatDuration(project.sourceDurationSeconds)}</span>
            </div>
          )}

          {/* Aspect Ratio Badge */}
          <div className="absolute top-2.5 left-2.5 bg-charcoal-950/90 backdrop-blur-sm text-brand-300 font-mono text-[10px] font-bold px-2 py-0.5 rounded-md border border-brand-500/30 flex items-center gap-1">
            <Smartphone className="w-3 h-3 text-brand-400" />
            <span>{project.outputRatio}</span>
          </div>

          {/* Status Badge overlay */}
          <div className="absolute top-2.5 right-2.5">
            <StatusBadge status={project.status} />
          </div>
        </div>

        {/* Card Body */}
        <div className="p-4 space-y-3">
          {/* Source indicator */}
          <div className="flex items-center gap-2 text-xs text-charcoal-400">
            {isUrlSource ? (
              <span className="flex items-center gap-1 text-red-400">
                <Youtube className="w-3.5 h-3.5" />
                <span className="truncate max-w-[200px]">
                  {project.source.url?.replace(/^https?:\/\/(www\.)?/, '')}
                </span>
              </span>
            ) : (
              <span className="flex items-center gap-1 text-brand-400">
                <Upload className="w-3.5 h-3.5" />
                <span className="truncate max-w-[200px]">
                  {project.source.fileName || 'Uploaded Raw Video'}
                </span>
              </span>
            )}
            <span>•</span>
            <span className="text-charcoal-400">
              {formatRelativeTime(project.createdAt)}
            </span>
          </div>

          {/* Title */}
          <h3 className="text-sm font-semibold text-white group-hover:text-brand-300 transition-colors line-clamp-2 leading-snug">
            {project.title}
          </h3>

          {/* Cloud Storage & Pipeline Metadata Tags */}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {project.source.type === 'upload' ? (
              project.uploadStatus === 'completed' || project.storagePath ? (
                <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                  <span>Cloud Storage (raw-videos)</span>
                </span>
              ) : project.uploadStatus === 'uploading' ? (
                <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  <Loader2 className="w-3 h-3 text-amber-400 animate-spin" />
                  <span>Uploading {project.uploadProgress || 0}%</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-charcoal-800 text-charcoal-400 border border-charcoal-700">
                  <HardDrive className="w-3 h-3" />
                  <span>Uploaded Video</span>
                </span>
              )
            ) : (
              <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">
                <Youtube className="w-3 h-3 text-sky-400" />
                <span>External Video Stream</span>
              </span>
            )}

            <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-charcoal-800 text-charcoal-300 border border-charcoal-700">
              <Layers className="w-3 h-3 text-brand-400" />
              <span>{project.clipCount} Clips</span>
            </span>

            <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-charcoal-800 text-charcoal-300 border border-charcoal-700">
              <Sparkles className="w-3 h-3 text-amber-400" />
              <span className="capitalize">{project.captionPreset.replace('_', ' ')}</span>
            </span>
          </div>
        </div>
      </div>

      {/* Card Footer Actions */}
      <div className="p-4 pt-0 border-t border-charcoal-800/60 mt-3 flex items-center justify-between gap-2">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => onOpenProject && onOpenProject(project)}
          className="flex-1 text-xs"
          leftIcon={<Play className="w-3 h-3 text-brand-400" />}
        >
          {project.status === 'ready_for_review'
            ? 'Review Highlights'
            : project.status === 'completed'
            ? 'View Clips'
            : 'Inspect Details'}
        </Button>

        {onDeleteProject && (
          <button
            onClick={() => onDeleteProject(project.id)}
            className="p-2 rounded-lg text-charcoal-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
            title="Delete Project"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        )}
      </div>
    </Card>
  );
};
