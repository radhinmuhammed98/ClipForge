import React, { useState, useEffect, useRef } from 'react';
import { ClipItem, AspectRatio, CaptionPresetId } from '../types';
import { Button } from '../components/common/Button';
import { Modal } from '../components/common/Modal';
import { ProgressBar } from '../components/common/ProgressBar';
import { ProjectService, isValidUuid } from '../services/projectService';
import { formatDuration } from '../utils/formatters';
import { actionLogger } from '../utils/actionLogger';
import {
  Film,
  TrendingUp,
  Play,
  Sparkles,
  Download,
  Copy,
  Check,
  Search,
  Filter,
  Layers,
  Sliders,
  Type,
  AlertCircle,
  RefreshCw,
  Scissors,
  Save,
  Trash2,
  MessageSquareQuote,
} from 'lucide-react';

export interface MyClipsPageProps {
  clips: ClipItem[];
  selectedClip?: ClipItem | null;
  projectFilterId?: string | null;
  onClearProjectFilter?: () => void;
  onSelectClip: (clip: ClipItem | null) => void;
  onNavigate: (path: string) => void;
  onClipUpdated?: () => void;
}

export const MyClipsPage: React.FC<MyClipsPageProps> = ({
  clips,
  selectedClip,
  projectFilterId,
  onClearProjectFilter,
  onSelectClip,
  onNavigate,
  onClipUpdated,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [minScoreFilter, setMinScoreFilter] = useState<number>(0);
  const [isCopied, setIsCopied] = useState(false);

  // M04 Cloud Video Rendering State
  const [renderRatio, setRenderRatio] = useState<AspectRatio>('9:16');
  const [captionPreset, setCaptionPreset] = useState<CaptionPresetId>('hormozi');
  const [cropMode, setCropMode] = useState<'center_crop' | 'blur_padding'>('center_crop');
  const [renderStatus, setRenderStatus] = useState<'ready' | 'rendering' | 'exported' | 'failed'>('ready');
  const [renderProgress, setRenderProgress] = useState<number>(0);
  const [renderMessage, setRenderMessage] = useState<string>('');
  const [isDispatching, setIsDispatching] = useState<boolean>(false);
  const [signedVideoUrl, setSignedVideoUrl] = useState<string | null>(null);
  const [rawPreviewUrl, setRawPreviewUrl] = useState<string | null>(null);

  // Review & Trim Editing State
  const [editTitle, setEditTitle] = useState<string>('');
  const [editHook, setEditHook] = useState<string>('');
  const [editStartTime, setEditStartTime] = useState<string>('0');
  const [editEndTime, setEditEndTime] = useState<string>('30');
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);
  const [isDeletingClip, setIsDeletingClip] = useState<boolean>(false);
  const [isDownloading, setIsDownloading] = useState<boolean>(false);

  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Synchronize state when selectedClip changes
  useEffect(() => {
    let isMounted = true;

    if (selectedClip) {
      setRenderRatio(selectedClip.aspectRatio || '9:16');
      setCaptionPreset(selectedClip.captionPreset || 'hormozi');
      setRenderStatus(selectedClip.status);
      setRenderProgress(selectedClip.status === 'exported' ? 100 : 0);
      setRenderMessage('');
      setSignedVideoUrl(null);
      setRawPreviewUrl(null);
      setEditTitle(selectedClip.title || '');
      setEditHook(selectedClip.hook || selectedClip.summary || '');
      setEditStartTime(String(selectedClip.startTime ?? 0));
      setEditEndTime(String(selectedClip.endTime ?? 30));

      actionLogger.log(
        'Clip Review',
        `Opened "${selectedClip.title}" (${selectedClip.status}, ${selectedClip.startTime}s-${selectedClip.endTime}s)`,
        'info'
      );

      // If clip is already rendered and has storage_path, fetch secure signed URL from rendered-clips
      if (selectedClip.status === 'exported' && selectedClip.storagePath) {
        ProjectService.getRenderedClipSignedUrl(selectedClip.storagePath).then((res) => {
          if (!isMounted) return;
          if (res.signedUrl) {
            setSignedVideoUrl(res.signedUrl);
          } else if (res.error) {
            actionLogger.log('Clip Preview', `Rendered signed URL error: ${res.error}`, 'warn');
          }
        });
      } else if (isValidUuid(selectedClip.projectId)) {
        // Pre-render review: load raw uploaded source video preview if available
        ProjectService.getRawVideoPreviewUrl(selectedClip.projectId, selectedClip.storagePath).then((res) => {
          if (!isMounted) return;
          if (res.signedUrl) {
            setRawPreviewUrl(res.signedUrl);
          }
        });
      }

      // If clip is in 'rendering' state, start polling real progress
      if (selectedClip.status === 'rendering') {
        startProgressPolling(selectedClip.id);
      }
    } else {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
    }

    return () => {
      isMounted = false;
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
    };
  }, [selectedClip?.id, selectedClip?.status, selectedClip?.storagePath]);

  const startProgressPolling = (clipId: string) => {
    if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);

    let pollCount = 0;
    const MAX_POLLS = 150; // Max 5 minutes (150 * 2000ms)

    pollIntervalRef.current = setInterval(async () => {
      pollCount++;
      if (pollCount > MAX_POLLS) {
        if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
        setRenderMessage('Rendering is taking longer than usual. Please check worker status.');
        return;
      }

      const jobInfo = await ProjectService.getClipRenderProgress(clipId);
      if (jobInfo) {
        setRenderProgress(jobInfo.progress);
        if (jobInfo.status === 'completed' || jobInfo.progress >= 100) {
          setRenderStatus('exported');
          setRenderProgress(100);
          setRenderMessage('');
          if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
          onClipUpdated?.();

          const finalStoragePath = jobInfo.storagePath || selectedClip?.storagePath;
          if (finalStoragePath) {
            const urlRes = await ProjectService.getRenderedClipSignedUrl(finalStoragePath);
            if (urlRes.signedUrl) setSignedVideoUrl(urlRes.signedUrl);
          }
        } else if (jobInfo.status === 'failed') {
          setRenderStatus('failed');
          setRenderMessage(jobInfo.errorMessage || 'Rendering failed.');
          if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
        }
      }
    }, 2000);
  };

  const handleSaveReviewEdits = async () => {
    if (!selectedClip) return;
    setIsSavingEdit(true);
    const parsedStart = Number(editStartTime);
    const parsedEnd = Number(editEndTime);

    const res = await ProjectService.updateClip(selectedClip.id, {
      title: editTitle,
      hook: editHook,
      startTime: Number.isFinite(parsedStart) ? parsedStart : selectedClip.startTime,
      endTime: Number.isFinite(parsedEnd) ? parsedEnd : selectedClip.endTime,
      aspectRatio: renderRatio,
      captionPreset,
    });

    setIsSavingEdit(false);
    setRenderMessage(res.message);
    if (res.success) {
      onClipUpdated?.();
    }
  };

  const handleDeleteClip = async () => {
    if (!selectedClip || isDeletingClip) return;
    setIsDeletingClip(true);
    const res = await ProjectService.deleteClip(selectedClip.id);
    setIsDeletingClip(false);
    if (res.success) {
      onSelectClip(null);
      onClipUpdated?.();
    } else {
      setRenderMessage(res.message);
    }
  };

  const handleStartRender = async () => {
    if (!selectedClip) return;
    setIsDispatching(true);

    try {
      const parsedStart = Number(editStartTime);
      const parsedEnd = Number(editEndTime);
      const hasReviewEdits =
        editTitle.trim() !== (selectedClip.title || '').trim() ||
        editHook.trim() !== (selectedClip.hook || selectedClip.summary || '').trim() ||
        (Number.isFinite(parsedStart) && Math.abs(parsedStart - selectedClip.startTime) > 0.001) ||
        (Number.isFinite(parsedEnd) && Math.abs(parsedEnd - selectedClip.endTime) > 0.001);

      if (hasReviewEdits && isValidUuid(selectedClip.id)) {
        setRenderMessage('Saving review edits before rendering...');
        const saveRes = await ProjectService.updateClip(selectedClip.id, {
          title: editTitle,
          hook: editHook,
          startTime: Number.isFinite(parsedStart) ? parsedStart : selectedClip.startTime,
          endTime: Number.isFinite(parsedEnd) ? parsedEnd : selectedClip.endTime,
          aspectRatio: renderRatio,
          captionPreset,
        });
        if (!saveRes.success) {
          setRenderMessage(`Could not save review edits: ${saveRes.message}`);
          return;
        }
        onClipUpdated?.();
      }

      setRenderMessage('Dispatching job to cloud FFmpeg worker...');
      const res = await ProjectService.triggerClipRender(selectedClip.id, {
        outputRatio: renderRatio,
        captionPreset,
        cropMode,
      });

      if (res.success) {
        setRenderStatus('rendering');
        setRenderProgress(10);
        setRenderMessage('Queued in cloud render queue. Worker starting FFmpeg...');
        startProgressPolling(selectedClip.id);
      } else {
        setRenderMessage(res.message);
      }
    } catch (err: any) {
      setRenderMessage(err.message || 'Failed to dispatch render job.');
    } finally {
      setIsDispatching(false);
    }
  };

  const filteredClips = clips.filter((clip) => {
    const matchesProject = !projectFilterId || clip.projectId === projectFilterId;
    const matchesSearch =
      clip.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
      clip.summary.toLowerCase().includes(searchQuery.toLowerCase()) ||
      clip.projectTitle.toLowerCase().includes(searchQuery.toLowerCase());
    const matchesScore = clip.viralityScore >= minScoreFilter;
    return matchesProject && matchesSearch && matchesScore;
  });

  const handleCopyText = (text: string) => {
    navigator.clipboard.writeText(text);
    setIsCopied(true);
    setTimeout(() => setIsCopied(false), 2000);
  };

  return (
    <div className="space-y-6 pb-16">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-charcoal-800 pb-5">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-extrabold text-white tracking-tight">
              My Clips Library
            </h1>
            <span className="text-xs font-mono bg-brand-500/15 text-brand-300 px-2 py-0.5 rounded-full border border-brand-500/30">
              {filteredClips.length} Shorts
            </span>
          </div>
          <p className="text-xs text-charcoal-400 mt-1">
            AI-extracted vertical shorts ready for Cloud FFmpeg rendering, caption burning, and export
          </p>
        </div>

        <div className="flex items-center gap-2">
          {projectFilterId && onClearProjectFilter && (
            <Button
              size="sm"
              variant="secondary"
              onClick={onClearProjectFilter}
            >
              Show All Projects
            </Button>
          )}
          <Button
            size="sm"
            onClick={() => onNavigate('new-project')}
            leftIcon={<Sparkles className="w-4 h-4" />}
          >
            Create New Clips
          </Button>
        </div>
      </div>

      {/* Filters and Search Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-charcoal-900 p-3 rounded-xl border border-charcoal-800">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-charcoal-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search clips by hook, keywords, or source project..."
            className="w-full bg-charcoal-950 border border-charcoal-800 rounded-lg pl-9 pr-3.5 py-2 text-xs text-white placeholder:text-charcoal-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
          />
        </div>

        <div className="flex items-center gap-2">
          <Filter className="w-3.5 h-3.5 text-charcoal-400 shrink-0" />
          <select
            value={minScoreFilter}
            onChange={(e) => setMinScoreFilter(Number(e.target.value))}
            className="bg-charcoal-950 border border-charcoal-800 rounded-lg px-2.5 py-2 text-xs text-charcoal-200 focus:outline-none focus:ring-1 focus:ring-brand-500"
          >
            <option value="0">All Virality Scores</option>
            <option value="90">Viral Tier (90+ score)</option>
            <option value="85">High Potential (85+ score)</option>
          </select>
        </div>
      </div>

      {/* Clips Grid */}
      {filteredClips.length === 0 ? (
        <div className="p-12 text-center bg-charcoal-900 border border-charcoal-800 rounded-2xl space-y-3">
          <Film className="w-10 h-10 text-charcoal-600 mx-auto" />
          <p className="text-sm font-semibold text-white">No clips match your query</p>
          <p className="text-xs text-charcoal-400">
            Try resetting your search query or viral score filter.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-5">
          {filteredClips.map((clip) => (
            <div
              key={clip.id}
              onClick={() => onSelectClip(clip)}
              className="bg-charcoal-900 border border-charcoal-800 rounded-xl overflow-hidden hover:border-brand-500/50 hover:shadow-glow-sm transition-all duration-200 cursor-pointer group flex flex-col justify-between"
            >
              <div>
                {/* 9:16 Aspect ratio miniature thumbnail */}
                <div className="relative aspect-[9/13] w-full bg-charcoal-950 overflow-hidden">
                  <img
                    src={clip.thumbnailUrl}
                    alt={clip.title}
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300 opacity-85 group-hover:opacity-100"
                  />

                  {/* Virality Score Badge */}
                  <div className="absolute top-2.5 left-2.5 bg-charcoal-950/90 backdrop-blur-md px-2 py-1 rounded-md border border-brand-500/40 text-brand-300 font-mono text-xs font-bold flex items-center gap-1 shadow-md">
                    <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
                    <span>{clip.viralityScore}</span>
                  </div>

                  {/* Duration Badge */}
                  <div className="absolute bottom-2.5 right-2.5 bg-charcoal-950/90 backdrop-blur-sm text-white font-mono text-[10px] px-1.5 py-0.5 rounded border border-charcoal-700">
                    {formatDuration(clip.durationSeconds)}
                  </div>

                  {/* Status Overlay Badge */}
                  <div className="absolute top-2.5 right-2.5">
                    {clip.status === 'exported' ? (
                      <span className="bg-emerald-500/90 text-white font-mono text-[10px] px-2 py-0.5 rounded-full font-bold shadow-md">
                        Rendered
                      </span>
                    ) : clip.status === 'rendering' ? (
                      <span className="bg-amber-500/90 text-white font-mono text-[10px] px-2 py-0.5 rounded-full font-bold shadow-md animate-pulse">
                        Rendering...
                      </span>
                    ) : (
                      <span className="bg-charcoal-800/90 text-charcoal-300 font-mono text-[10px] px-2 py-0.5 rounded-full border border-charcoal-700">
                        Draft
                      </span>
                    )}
                  </div>

                  {/* Play overlay button */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity bg-charcoal-950/40">
                    <div className="w-11 h-11 rounded-full bg-brand-500 text-white flex items-center justify-center shadow-glow">
                      <Play className="w-5 h-5 fill-white translate-x-0.5" />
                    </div>
                  </div>
                </div>

                {/* Content */}
                <div className="p-3.5 space-y-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[10px] font-mono text-charcoal-400 truncate">
                      {clip.projectTitle}
                    </span>
                    {clip.category && (
                      <span className="text-[9px] font-mono uppercase px-1.5 py-0.2 rounded bg-charcoal-800 text-brand-300 border border-charcoal-700">
                        {clip.category}
                      </span>
                    )}
                  </div>
                  <h3 className="text-xs font-semibold text-white group-hover:text-brand-300 transition-colors line-clamp-2 leading-snug">
                    {clip.title}
                  </h3>
                  <p className="text-[11px] text-charcoal-400 line-clamp-2">
                    {clip.hook || clip.hookReason}
                  </p>
                </div>
              </div>

              {/* Footer */}
              <div className="p-3 pt-0 border-t border-charcoal-800/80 mt-2 flex items-center justify-between text-xs text-charcoal-400">
                <span className="capitalize text-[11px] font-mono text-brand-400">
                  {clip.captionPreset.replace('_', ' ')}
                </span>
                <span className="text-[11px] text-emerald-400 font-mono">
                  {formatDuration(clip.startTime)} - {formatDuration(clip.endTime)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* M04 Cloud Video Render Studio Modal */}
      {selectedClip && (
        <Modal
          isOpen={true}
          onClose={() => onSelectClip(null)}
          title={selectedClip.title}
          description={`Project: ${selectedClip.projectTitle} • Millisecond Cut: ${selectedClip.startTime.toFixed(2)}s to ${selectedClip.endTime.toFixed(2)}s`}
          maxWidth="xl"
          footer={
            <div className="w-full flex items-center justify-between">
              <div className="text-xs text-charcoal-400 flex items-center gap-2">
                <span>Status:</span>
                {renderStatus === 'exported' ? (
                  <span className="text-emerald-400 font-semibold flex items-center gap-1">
                    <Check className="w-3.5 h-3.5" /> Cloud Render Complete (1080p MP4)
                  </span>
                ) : renderStatus === 'rendering' ? (
                  <span className="text-amber-400 font-semibold flex items-center gap-1 animate-pulse">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Rendering in Progress ({renderProgress}%)
                  </span>
                ) : renderStatus === 'failed' ? (
                  <span className="text-rose-400 font-semibold flex items-center gap-1">
                    <AlertCircle className="w-3.5 h-3.5" /> Rendering Failed
                  </span>
                ) : (
                  <span className="text-charcoal-400">Ready to Render</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {isValidUuid(selectedClip.id) && (
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={renderStatus === 'rendering' || isDeletingClip}
                    isLoading={isDeletingClip}
                    onClick={handleDeleteClip}
                    leftIcon={<Trash2 className="w-3.5 h-3.5" />}
                  >
                    Delete
                  </Button>
                )}

                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => handleCopyText(editHook || selectedClip.summary)}
                  leftIcon={isCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                >
                  {isCopied ? 'Copied' : 'Copy Hook'}
                </Button>

                {renderStatus === 'exported' && signedVideoUrl && (
                  <Button
                    size="sm"
                    variant="secondary"
                    isLoading={isDownloading}
                    disabled={isDownloading}
                    leftIcon={<Download className="w-3.5 h-3.5" />}
                    onClick={async () => {
                      if (isDownloading) return;
                      setIsDownloading(true);
                      const safeName = `${(selectedClip.title || 'clipforge-short').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 40)}.mp4`;
                      try {
                        const dlRes = selectedClip.storagePath
                          ? await ProjectService.getRenderedClipSignedUrl(selectedClip.storagePath, 3600, safeName)
                          : {};
                        const targetUrl = dlRes.signedUrl || signedVideoUrl;
                        const response = await fetch(targetUrl);
                        if (!response.ok) {
                          throw new Error(`Download failed (HTTP ${response.status})`);
                        }
                        const blob = await response.blob();
                        const blobUrl = URL.createObjectURL(blob);
                        const link = document.createElement('a');
                        link.href = blobUrl;
                        link.download = safeName;
                        document.body.appendChild(link);
                        link.click();
                        link.remove();
                        setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
                        actionLogger.log('Export Download', `Downloaded ${safeName} (${(blob.size / 1024 / 1024).toFixed(2)} MB)`, 'success');
                        setRenderMessage(`Downloaded ${safeName} (${(blob.size / 1024 / 1024).toFixed(2)} MB).`);
                      } catch (err: any) {
                        actionLogger.log('Export Download', `Download failed: ${err.message}`, 'error');
                        setRenderMessage(err.message || 'Could not download MP4 file.');
                      } finally {
                        setIsDownloading(false);
                      }
                    }}
                  >
                    Download MP4
                  </Button>
                )}

                <Button
                  size="sm"
                  variant="primary"
                  disabled={renderStatus === 'rendering' || isDispatching}
                  onClick={handleStartRender}
                  leftIcon={renderStatus === 'rendering' ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                >
                  {renderStatus === 'rendering'
                    ? `Rendering (${renderProgress}%)`
                    : renderStatus === 'exported'
                    ? 'Re-Render (FFmpeg)'
                    : renderStatus === 'failed'
                    ? 'Retry Render (FFmpeg)'
                    : 'Render Video (FFmpeg)'}
                </Button>
              </div>
            </div>
          }
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* Left: Video Preview Player or Phone Simulator Frame */}
            <div className="flex flex-col items-center justify-center">
              <div className="w-56 aspect-[9/16] bg-charcoal-950 rounded-2xl border-2 border-charcoal-750 relative overflow-hidden shadow-2xl flex flex-col justify-between">
                {signedVideoUrl ? (
                  /* Real rendered MP4 playback */
                  <video
                    src={signedVideoUrl}
                    controls
                    className="w-full h-full object-cover rounded-2xl"
                  />
                ) : rawPreviewUrl ? (
                  /* Pre-render source video playback scoped to clip trim range */
                  <video
                    key={rawPreviewUrl}
                    src={`${rawPreviewUrl}#t=${Math.max(0, Number(editStartTime) || 0)},${Math.max(1, Number(editEndTime) || 30)}`}
                    controls
                    className="w-full h-full object-cover rounded-2xl"
                  />
                ) : (
                  /* Visual layout frame for external URL-only sources */
                  <>
                    <img
                      src={selectedClip.thumbnailUrl}
                      alt={selectedClip.title}
                      className="absolute inset-0 w-full h-full object-cover opacity-75"
                    />

                    {/* Top overlay pills */}
                    <div className="relative z-10 flex items-center justify-between p-3">
                      <div className="bg-charcoal-950/80 backdrop-blur-md px-2 py-0.5 rounded text-[10px] font-mono text-brand-300 font-bold border border-brand-500/30">
                        Score: {selectedClip.viralityScore}
                      </div>
                      <div className="bg-charcoal-950/80 backdrop-blur-md px-2 py-0.5 rounded text-[10px] font-mono text-white border border-charcoal-700">
                        {formatDuration(selectedClip.durationSeconds)}
                      </div>
                    </div>

                    {/* Animated Subtitle Simulator Overlay */}
                    <div className="relative z-10 text-center bg-charcoal-950/80 backdrop-blur-sm p-2.5 mx-3 rounded-lg border border-charcoal-700/60 my-auto">
                      <p className={`text-xs font-black uppercase tracking-wide drop-shadow-md ${
                        captionPreset === 'hyper_glow' ? 'text-cyan-300' :
                        captionPreset === 'karaoke_pop' ? 'text-lime-300' :
                        captionPreset === 'minimalist' ? 'text-white' : 'text-amber-300'
                      }`}>
                        "{editHook || selectedClip.hook || 'DYNAMIC VIRAL SUBTITLE'}"
                      </p>
                      <span className="text-[9px] font-mono text-charcoal-400 block mt-1">
                        Preset: {captionPreset}
                      </span>
                    </div>

                    {/* Bottom scrubber */}
                    <div className="relative z-10 space-y-1 p-3 bg-gradient-to-t from-charcoal-950/90 to-transparent">
                      <div className="h-1 bg-charcoal-700 rounded-full overflow-hidden">
                        <div className="h-full bg-brand-500 w-1/3" />
                      </div>
                      <div className="flex justify-between text-[9px] font-mono text-charcoal-400">
                        <span>{formatDuration(Number(editStartTime) || selectedClip.startTime)}</span>
                        <span>{formatDuration(Number(editEndTime) || selectedClip.endTime)}</span>
                      </div>
                    </div>
                  </>
                )}
              </div>

              <span className="mt-2.5 text-[10px] font-mono text-charcoal-400">
                {signedVideoUrl
                  ? 'Rendered 1080p MP4 (rendered-clips)'
                  : rawPreviewUrl
                  ? 'Source Video Preview (raw-videos)'
                  : 'Visual Mockup (Upload an MP4 to preview & render)'}
              </span>

              {/* Progress bar during rendering */}
              {renderStatus === 'rendering' && (
                <div className="w-full mt-4 space-y-1.5">
                  <div className="flex justify-between text-[11px] font-mono">
                    <span className="text-brand-300">FFmpeg Rendering</span>
                    <span className="text-white font-bold">{renderProgress}%</span>
                  </div>
                  <ProgressBar value={renderProgress} size="sm" variant="brand" />
                  <p className="text-[10px] text-charcoal-400 text-center animate-pulse">
                    Accurately trimming, applying {cropMode.replace('_', ' ')}, and burning {captionPreset} subtitles...
                  </p>
                </div>
              )}
            </div>

            {/* Right: Review Editor, AI Notes & Render Configuration */}
            <div className="space-y-3 text-xs max-h-[65vh] overflow-y-auto pr-1">
              {/* Review & Trim Editor */}
              <div className="p-3 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-white flex items-center gap-1.5">
                    <Scissors className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Review & Trim Clip</span>
                  </label>
                  <Button
                    size="sm"
                    variant="secondary"
                    isLoading={isSavingEdit}
                    disabled={renderStatus === 'rendering'}
                    onClick={handleSaveReviewEdits}
                    leftIcon={<Save className="w-3 h-3" />}
                  >
                    Save Edits
                  </Button>
                </div>

                <div className="space-y-2">
                  <input
                    type="text"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    placeholder="Clip title..."
                    className="w-full bg-charcoal-900 border border-charcoal-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:ring-1 focus:ring-brand-500"
                  />
                  <textarea
                    rows={2}
                    value={editHook}
                    onChange={(e) => setEditHook(e.target.value)}
                    placeholder="Viral hook / burned subtitle text..."
                    className="w-full bg-charcoal-900 border border-charcoal-700 rounded-lg px-2.5 py-1.5 text-xs text-charcoal-200 focus:outline-none focus:ring-1 focus:ring-brand-500"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <span className="text-[10px] font-mono text-charcoal-400 block mb-1">Start (sec)</span>
                      <input
                        type="number"
                        step="0.5"
                        min="0"
                        value={editStartTime}
                        onChange={(e) => setEditStartTime(e.target.value)}
                        className="w-full bg-charcoal-900 border border-charcoal-700 rounded-lg px-2.5 py-1 text-xs font-mono text-white focus:outline-none focus:ring-1 focus:ring-brand-500"
                      />
                    </div>
                    <div>
                      <span className="text-[10px] font-mono text-charcoal-400 block mb-1">End (sec)</span>
                      <input
                        type="number"
                        step="0.5"
                        min="1"
                        value={editEndTime}
                        onChange={(e) => setEditEndTime(e.target.value)}
                        className="w-full bg-charcoal-900 border border-charcoal-700 rounded-lg px-2.5 py-1 text-xs font-mono text-white focus:outline-none focus:ring-1 focus:ring-brand-500"
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* AI Reasoning & Transcript Excerpt */}
              {(selectedClip.hookReason || selectedClip.transcriptExcerpt) && (
                <div className="p-3 bg-charcoal-900/70 rounded-xl border border-charcoal-800 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-brand-300">
                    <MessageSquareQuote className="w-3.5 h-3.5" />
                    <span>Gemini AI Discovery Reasoning</span>
                  </div>
                  {selectedClip.hookReason && (
                    <p className="text-[11px] text-charcoal-300 leading-relaxed">{selectedClip.hookReason}</p>
                  )}
                  {selectedClip.transcriptExcerpt && (
                    <p className="text-[10px] font-mono text-charcoal-400 italic border-l-2 border-brand-500/40 pl-2">
                      "{selectedClip.transcriptExcerpt}"
                    </p>
                  )}
                </div>
              )}
              {/* Aspect Ratio Config */}
              <div className="p-3 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-2">
                <label className="text-xs font-semibold text-white flex items-center gap-1.5">
                  <Sliders className="w-3.5 h-3.5 text-brand-400" />
                  <span>Output Aspect Ratio</span>
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {(['9:16', '1:1', '16:9'] as AspectRatio[]).map((ratio) => (
                    <button
                      key={ratio}
                      type="button"
                      disabled={renderStatus === 'rendering'}
                      onClick={() => setRenderRatio(ratio)}
                      className={`py-1.5 px-2.5 rounded-lg font-mono text-xs font-semibold border transition-all text-center ${
                        renderRatio === ratio
                          ? 'bg-brand-500/20 text-brand-300 border-brand-500'
                          : 'bg-charcoal-900 text-charcoal-400 border-charcoal-700 hover:border-charcoal-600'
                      }`}
                    >
                      {ratio} {ratio === '9:16' ? '(Vertical)' : ratio === '1:1' ? '(Square)' : '(Landscape)'}
                    </button>
                  ))}
                </div>
              </div>

              {/* Crop Mode Config */}
              <div className="p-3 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-2">
                <label className="text-xs font-semibold text-white flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-brand-400" />
                  <span>Crop / Framing Mode</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={renderStatus === 'rendering'}
                    onClick={() => setCropMode('center_crop')}
                    className={`py-1.5 px-2 rounded-lg text-xs font-medium border text-left transition-all ${
                      cropMode === 'center_crop'
                        ? 'bg-brand-500/20 text-brand-300 border-brand-500'
                        : 'bg-charcoal-900 text-charcoal-400 border-charcoal-700'
                    }`}
                  >
                    <span className="block font-semibold">Center Crop</span>
                    <span className="text-[10px] text-charcoal-400 block">Tight action focus</span>
                  </button>
                  <button
                    type="button"
                    disabled={renderStatus === 'rendering'}
                    onClick={() => setCropMode('blur_padding')}
                    className={`py-1.5 px-2 rounded-lg text-xs font-medium border text-left transition-all ${
                      cropMode === 'blur_padding'
                        ? 'bg-brand-500/20 text-brand-300 border-brand-500'
                        : 'bg-charcoal-900 text-charcoal-400 border-charcoal-700'
                    }`}
                  >
                    <span className="block font-semibold">Blurred Background</span>
                    <span className="text-[10px] text-charcoal-400 block">Preserve full 16:9 canvas</span>
                  </button>
                </div>
              </div>

              {/* Caption Preset Selector */}
              <div className="p-3 bg-charcoal-850 rounded-xl border border-charcoal-800 space-y-2">
                <label className="text-xs font-semibold text-white flex items-center gap-1.5">
                  <Type className="w-3.5 h-3.5 text-amber-400" />
                  <span>Burned-in Caption Style</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {(['hormozi', 'hyper_glow', 'minimalist', 'karaoke_pop'] as CaptionPresetId[]).map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={renderStatus === 'rendering'}
                      onClick={() => setCaptionPreset(preset)}
                      className={`py-1.5 px-2.5 rounded-lg text-xs font-medium border text-left capitalize transition-all ${
                        captionPreset === preset
                          ? 'bg-amber-500/20 text-amber-300 border-amber-500'
                          : 'bg-charcoal-900 text-charcoal-400 border-charcoal-700'
                      }`}
                    >
                      {preset.replace('_', ' ')}
                    </button>
                  ))}
                </div>
              </div>

              {/* Notices / Messages */}
              {renderMessage && (
                <div className={`p-2.5 rounded-lg text-[11px] flex items-start gap-2 ${
                  renderStatus === 'failed'
                    ? 'bg-rose-950/40 border border-rose-500/40 text-rose-300'
                    : 'bg-charcoal-950 border border-brand-500/30 text-charcoal-300'
                }`}>
                  <AlertCircle className={`w-4 h-4 shrink-0 mt-0.5 ${renderStatus === 'failed' ? 'text-rose-400' : 'text-brand-400'}`} />
                  <span>{renderMessage}</span>
                </div>
              )}
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};
