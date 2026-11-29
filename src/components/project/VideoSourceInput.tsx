import React, { useState } from 'react';
import {
  Link,
  Upload,
  CheckCircle2,
  AlertCircle,
  FileVideo,
  X,
  Youtube,
  Cloud,
  Sparkles,
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { VideoSource } from '../../types';
import {
  validateVideoUrl,
  validateVideoFile,
  validateVideoFileSignature,
  SUPPORTED_VIDEO_EXTENSIONS,
  DEFAULT_MAX_FILE_SIZE_BYTES,
} from '../../services/validation';
import { formatFileSize } from '../../utils/formatters';

export interface VideoSourceInputProps {
  source: VideoSource;
  onChange: (source: VideoSource, file?: File | null) => void;
  maxUploadSizeBytes?: number;
  error?: string;
}

export const VideoSourceInput: React.FC<VideoSourceInputProps> = ({
  source,
  onChange,
  maxUploadSizeBytes = DEFAULT_MAX_FILE_SIZE_BYTES,
  error: parentError,
}) => {
  const [activeTab, setActiveTab] = useState<'url' | 'upload'>(source.type);
  const [urlInput, setUrlInput] = useState(source.url || '');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const effectiveLimitBytes =
    Number.isFinite(maxUploadSizeBytes) && maxUploadSizeBytes > 0
      ? maxUploadSizeBytes
      : DEFAULT_MAX_FILE_SIZE_BYTES;
  const maxLimitLabel = formatFileSize(effectiveLimitBytes);

  // Quick sample URLs for user testing (strictly allowlisted YouTube URLs)
  const sampleUrls = [
    {
      label: 'Sample Video (YouTube)',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      thumbnail: 'https://images.unsplash.com/photo-1590602847861-f357a9332bbc?w=800&auto=format&fit=crop&q=80',
    },
  ];

  const handleUrlChange = (value: string) => {
    setUrlInput(value);
    if (!value.trim()) {
      setUrlError(null);
      onChange({ type: 'url', url: '' });
      return;
    }

    const validation = validateVideoUrl(value);
    if (!validation.isValid) {
      setUrlError(validation.errorMessage || 'Invalid video link');
      onChange({ type: 'url', url: value });
    } else {
      setUrlError(null);
      onChange({
        type: 'url',
        url: value,
        thumbnailUrl:
          validation.provider === 'youtube'
            ? `https://img.youtube.com/vi/${validation.videoId}/hqdefault.jpg`
            : undefined,
      });
    }
  };

  const handleFileDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      processSelectedFile(e.dataTransfer.files[0]);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      processSelectedFile(e.target.files[0]);
    }
  };

  const processSelectedFile = async (file: File) => {
    const basicValidation = validateVideoFile(file, effectiveLimitBytes);
    if (!basicValidation.isValid) {
      setFileError(basicValidation.errorMessage || 'Invalid video file');
      return;
    }

    const sigValidation = await validateVideoFileSignature(file, effectiveLimitBytes);
    if (!sigValidation.isValid) {
      setFileError(sigValidation.errorMessage || 'Unsupported video container signature');
      return;
    }

    setFileError(null);
    onChange(
      {
        type: 'upload',
        fileName: file.name,
        fileSize: file.size,
        fileType: file.type || 'video/mp4',
        previewUrl: URL.createObjectURL(file),
      },
      file
    );
  };

  const clearSelectedFile = () => {
    setFileError(null);
    onChange(
      {
        type: 'upload',
        fileName: undefined,
        fileSize: undefined,
        fileType: undefined,
        previewUrl: undefined,
      },
      null
    );
  };

  const selectTab = (tab: 'url' | 'upload') => {
    setActiveTab(tab);
    if (tab === 'url') {
      onChange({
        type: 'url',
        url: urlInput,
      });
    } else {
      onChange({
        type: 'upload',
        fileName: source.fileName,
        fileSize: source.fileSize,
        fileType: source.fileType,
        previewUrl: source.previewUrl,
      });
    }
  };

  const urlValidation = urlInput ? validateVideoUrl(urlInput) : null;

  return (
    <div className="space-y-4">
      {/* Source Type Selector */}
      <div className="flex p-1 bg-charcoal-900 rounded-xl border border-charcoal-800">
        <button
          type="button"
          onClick={() => selectTab('url')}
          className={cn(
            'flex-1 flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg text-sm font-medium transition-all select-none',
            activeTab === 'url'
              ? 'bg-charcoal-800 text-white shadow-sm border border-charcoal-700 font-semibold text-brand-300'
              : 'text-charcoal-400 hover:text-charcoal-200 hover:bg-charcoal-850/50'
          )}
        >
          <Link className="w-4 h-4 text-brand-400" />
          <span>Paste Video Link</span>
          <span className="text-[10px] font-mono uppercase bg-brand-500/15 text-brand-300 px-1.5 py-0.5 rounded border border-brand-500/20">
            YouTube HTTPS
          </span>
        </button>

        <button
          type="button"
          onClick={() => selectTab('upload')}
          className={cn(
            'flex-1 flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg text-sm font-medium transition-all select-none',
            activeTab === 'upload'
              ? 'bg-charcoal-800 text-white shadow-sm border border-charcoal-700 font-semibold text-brand-300'
              : 'text-charcoal-400 hover:text-charcoal-200 hover:bg-charcoal-850/50'
          )}
        >
          <Upload className="w-4 h-4 text-brand-400" />
          <span>Upload File</span>
          <span className="text-[10px] font-mono uppercase bg-charcoal-750 text-charcoal-300 px-1.5 py-0.5 rounded border border-charcoal-700">
            Up to {maxLimitLabel}
          </span>
        </button>
      </div>

      {/* Tab 1: URL Input */}
      {activeTab === 'url' && (
        <div className="space-y-3">
          <div className="relative">
            <div className="absolute left-3.5 top-1/2 -translate-y-1/2 text-charcoal-400">
              <Link className="w-5 h-5" />
            </div>
            <input
              type="url"
              value={urlInput}
              onChange={(e) => handleUrlChange(e.target.value)}
              placeholder="Paste public YouTube URL (https://www.youtube.com/watch?v=...)..."
              className={cn(
                'w-full bg-charcoal-900 border text-white text-sm rounded-xl py-3.5 pl-11 pr-10 transition-all shadow-inner',
                'placeholder:text-charcoal-500 focus:outline-none focus:ring-2 focus:ring-brand-500/50',
                urlError || parentError
                  ? 'border-rose-500/80 focus:border-rose-500 focus:ring-rose-500/30'
                  : urlValidation?.isValid
                  ? 'border-emerald-500/70 focus:border-emerald-500'
                  : 'border-charcoal-750 focus:border-brand-500 hover:border-charcoal-700'
              )}
            />
            {urlValidation?.isValid && (
              <div className="absolute right-3.5 top-1/2 -translate-y-1/2 text-emerald-400">
                <CheckCircle2 className="w-5 h-5" />
              </div>
            )}
          </div>

          {/* Validation Feedback */}
          {urlError && (
            <div className="flex items-center gap-2 text-xs text-rose-400 px-1">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{urlError}</span>
            </div>
          )}

          {urlValidation?.isValid && (
            <div className="flex items-center justify-between p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-xs">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-emerald-400" />
                <span>
                  Valid {urlValidation.provider === 'youtube' ? 'YouTube' : urlValidation.provider === 'vimeo' ? 'Vimeo' : 'Direct'} video source verified for cloud ingestion.
                </span>
              </div>
              <span className="font-mono text-[11px] bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-500/30">
                Ready for Pipeline
              </span>
            </div>
          )}

          {/* Quick Samples */}
          <div className="pt-2">
            <div className="flex items-center gap-2 text-xs text-charcoal-400 mb-2">
              <span>Try with a demo source:</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {sampleUrls.map((sample, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => handleUrlChange(sample.url)}
                  className="inline-flex items-center gap-1.5 text-xs bg-charcoal-850 hover:bg-charcoal-800 text-charcoal-300 hover:text-white px-3 py-1.5 rounded-lg border border-charcoal-750 hover:border-brand-500/40 transition-all"
                >
                  <Youtube className="w-3.5 h-3.5 text-red-400" />
                  <span>{sample.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-200/90 leading-relaxed">
            <strong>Cloud Link Note:</strong> Gemini analyzes public YouTube links natively for AI clip discovery. However, YouTube often blocks cloud worker IPs from downloading raw video frames for FFmpeg MP4 export — use <strong>Upload File (MP4)</strong> for guaranteed end-to-end rendering.
          </div>
        </div>
      )}

      {/* Tab 2: File Upload */}
      {activeTab === 'upload' && (
        <div className="space-y-3">
          {!source.fileName ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleFileDrop}
              className={cn(
                'border-2 border-dashed rounded-2xl p-8 text-center transition-all cursor-pointer relative group',
                isDragging
                  ? 'border-brand-500 bg-brand-500/10 scale-[1.01]'
                  : 'border-charcoal-750 hover:border-brand-500/50 hover:bg-charcoal-850/50 bg-charcoal-900/50'
              )}
            >
              <input
                type="file"
                accept={SUPPORTED_VIDEO_EXTENSIONS.join(',')}
                onChange={handleFileSelect}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
              />

              <div className="flex flex-col items-center justify-center space-y-3">
                <div className="w-14 h-14 rounded-2xl bg-charcoal-800 border border-charcoal-700/80 flex items-center justify-center text-brand-400 group-hover:scale-110 group-hover:text-brand-300 transition-all shadow-glow-sm">
                  <Upload className="w-7 h-7" />
                </div>

                <div>
                  <p className="text-sm font-semibold text-white">
                    Drag and drop your video file here, or{' '}
                    <span className="text-brand-400 underline underline-offset-2">browse</span>
                  </p>
                  <p className="text-xs text-charcoal-400 mt-1">
                    Supports MP4, MOV, WEBM, MKV (up to {maxLimitLabel})
                  </p>
                </div>

                <div className="flex items-center gap-2 pt-1 text-[11px] text-charcoal-400 bg-charcoal-800/80 px-3 py-1 rounded-full border border-charcoal-700">
                  <Cloud className="w-3.5 h-3.5 text-brand-400" />
                  <span>Direct Encrypted Upload to Private Storage • Quota Enforced Server-Side</span>
                </div>
              </div>
            </div>
          ) : (
            /* Selected File Summary Card */
            <div className="p-4 rounded-xl bg-charcoal-850 border border-brand-500/40 shadow-glow-sm flex items-center justify-between">
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="w-11 h-11 rounded-xl bg-brand-500/20 border border-brand-500/30 flex items-center justify-center text-brand-400 shrink-0">
                  <FileVideo className="w-6 h-6" />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-white truncate">
                    {source.fileName}
                  </p>
                  <div className="flex items-center gap-2 text-xs text-charcoal-400 mt-0.5">
                    <span className="font-mono text-charcoal-300">
                      {formatFileSize(source.fileSize)}
                    </span>
                    <span>•</span>
                    <span className="uppercase text-[11px] bg-charcoal-800 px-1.5 py-0.2 rounded border border-charcoal-700">
                      {source.fileType || 'video/mp4'}
                    </span>
                    <span>•</span>
                    <span className="text-emerald-400 font-medium flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Ready for Cloud Ingestion
                    </span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={clearSelectedFile}
                className="p-1.5 rounded-lg text-charcoal-400 hover:text-white hover:bg-charcoal-750 transition-colors ml-3"
                title="Remove file"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          )}

          {fileError && (
            <div className="flex items-center gap-2 text-xs text-rose-400 px-1">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{fileError}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
