import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  FileVideo,
  Link2,
  Loader2,
  Upload,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  ApiError,
  createJobFromUrl,
  fetchHealth,
  getLocalPreferences,
  uploadVideoAndAnalyse,
} from '@/lib/api';
import { cn, formatBytes, formatDuration } from '@/lib/utils';
import type { HealthResponse } from '@/types/api';

const ALLOWED_EXT = /\.(mp4|mov|webm|mkv|m4v)$/i;

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function HomePage() {
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [mode, setMode] = useState<'upload' | 'url'>('upload');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [videoUrl, setVideoUrl] = useState('');
  const [title, setTitle] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [statusLabel, setStatusLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);

  useEffect(() => {
    fetchHealth().then(setHealth).catch(() => {});
  }, []);

  const handleFileSelect = (file: File | null) => {
    setError(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (!ALLOWED_EXT.test(file.name) && !file.type.startsWith('video/')) {
      setError('Unsupported file format. Choose an MP4, MOV, WebM, or MKV video.');
      return;
    }
    if (health && file.size > health.limits.maxUploadBytes) {
      setError(
        `File (${formatBytes(file.size)}) exceeds the ${formatBytes(health.limits.maxUploadBytes)} upload limit.`,
      );
      return;
    }
    setSelectedFile(file);
    if (!title.trim()) {
      setTitle(file.name.replace(/\.[^.]+$/, ''));
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    handleFileSelect(e.dataTransfer.files?.[0] || null);
  };

  const handleAnalyse = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (mode === 'upload') {
      if (!selectedFile) {
        setError('Please select a video file to analyze.');
        return;
      }

      setSubmitting(true);
      setUploadPercent(0);
      setStatusLabel('Uploading video for analysis...');

      try {
        const res = await uploadVideoAndAnalyse(
          selectedFile,
          { title: title.trim() || undefined, prefs: getLocalPreferences() },
          (pct) => setUploadPercent(pct),
        );
        navigate(`/jobs/${res.job.id}`);
      } catch (err) {
        if (err instanceof ApiError && err.missing?.length) {
          setError(`${err.message} (Missing: ${err.missing.join(', ')})`);
        } else {
          setError(err instanceof Error ? err.message : 'Failed to upload video.');
        }
      } finally {
        setSubmitting(false);
        setUploadPercent(null);
        setStatusLabel(null);
      }
      return;
    }

    const trimmedUrl = videoUrl.trim();
    if (!trimmedUrl || !isValidHttpUrl(trimmedUrl)) {
      setError('Please enter a valid http:// or https:// video URL.');
      return;
    }

    setSubmitting(true);
    setStatusLabel('Validating URL and starting analysis...');
    try {
      const res = await createJobFromUrl(trimmedUrl, title.trim() || undefined);
      navigate(`/jobs/${res.job.id}`);
    } catch (err) {
      if (err instanceof ApiError && err.missing?.length) {
        setError(`${err.message} (Missing: ${err.missing.join(', ')})`);
      } else {
        setError(err instanceof Error ? err.message : 'Failed to import video URL.');
      }
    } finally {
      setSubmitting(false);
      setStatusLabel(null);
    }
  };

  const aiMissing = health && !health.services.ai.configured;
  const ffmpegMissing =
    health && (!health.services.ffmpeg.ffmpegAvailable || !health.services.ffmpeg.ffprobeAvailable);

  return (
    <div className="mx-auto max-w-4xl px-4 py-12 sm:px-6">
      <section className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          Turn Long Videos Into Short Clips
        </h1>
        <p className="text-sm text-muted-foreground">
          Upload a video or paste a supported video URL. AI detects the strongest hooks, FFmpeg exports MP4 clips, and temporary files auto-delete after download or expiry.
        </p>
      </section>

      {(aiMissing || ffmpegMissing) && (
        <div className="mt-5 flex items-start justify-between gap-3 rounded-md border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p className="font-medium">Backend configuration required before analysis can run.</p>
              <p className="mt-0.5 text-amber-800/90 dark:text-amber-300/90">
                {aiMissing &&
                  `AI provider "${health.services.ai.provider}" missing (${health.services.ai.missing.join(', ')}). `}
                {ffmpegMissing && 'FFmpeg or FFprobe binary unavailable. '}
              </p>
            </div>
          </div>
          <Link to="/settings" className="shrink-0 font-medium underline">
            Check Settings
          </Link>
        </div>
      )}

      <Card className="mt-6">
        <CardContent className="p-5">
          <form onSubmit={(e) => void handleAnalyse(e)} className="space-y-4">
            <Tabs value={mode} onValueChange={(v) => { setMode(v as 'upload' | 'url'); setError(null); }}>
              <TabsList>
                <TabsTrigger value="upload" className="gap-1.5">
                  <Upload className="h-3.5 w-3.5" />
                  Upload Video
                </TabsTrigger>
                <TabsTrigger value="url" className="gap-1.5">
                  <Link2 className="h-3.5 w-3.5" />
                  Paste Video URL
                </TabsTrigger>
              </TabsList>

              <TabsContent value="upload">
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={handleDrop}
                  onClick={() => !submitting && fileInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && !submitting) {
                      fileInputRef.current?.click();
                    }
                  }}
                  className={cn(
                    'flex cursor-pointer flex-col items-center justify-center rounded-md border border-dashed px-4 py-10 text-center transition-colors',
                    dragOver ? 'border-primary bg-accent' : 'hover:bg-accent/50',
                  )}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="video/mp4,video/quicktime,video/webm,video/x-matroska,.mp4,.mov,.webm,.mkv,.m4v"
                    className="hidden"
                    onChange={(e) => handleFileSelect(e.target.files?.[0] || null)}
                  />
                  <FileVideo className="h-7 w-7 text-muted-foreground" />
                  {selectedFile ? (
                    <div className="mt-2 space-y-0.5">
                      <p className="text-sm font-medium">{selectedFile.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {formatBytes(selectedFile.size)} — click to choose a different file
                      </p>
                    </div>
                  ) : (
                    <div className="mt-2 space-y-0.5">
                      <p className="text-sm font-medium">Drop a video file here or click to browse</p>
                      <p className="text-xs text-muted-foreground">
                        MP4, MOV, WebM, or MKV
                        {health
                          ? ` · max ${formatBytes(health.limits.maxUploadBytes)}, ${formatDuration(health.limits.maxVideoDurationSeconds)}`
                          : ''}
                      </p>
                    </div>
                  )}
                </div>
              </TabsContent>

              <TabsContent value="url">
                <div className="space-y-2">
                  <Label htmlFor="video-url">Video URL</Label>
                  <Input
                    id="video-url"
                    type="url"
                    placeholder="https://example.com/path/to/video.mp4"
                    value={videoUrl}
                    onChange={(e) => setVideoUrl(e.target.value)}
                    disabled={submitting}
                  />
                  <p className="text-xs text-muted-foreground">
                    Supports public, directly accessible video URLs (.mp4, .mov, .webm, .mkv). Private or DRM-protected sources are rejected.
                  </p>
                </div>
              </TabsContent>
            </Tabs>

            <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
              <div className="space-y-1.5">
                <Label htmlFor="video-title">Title (optional)</Label>
                <Input
                  id="video-title"
                  placeholder="Used for clip filenames"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  disabled={submitting}
                  maxLength={200}
                />
              </div>

              <Button type="submit" disabled={submitting} className="sm:min-w-[150px]">
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Processing...
                  </>
                ) : (
                  <>
                    Analyse Video
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </Button>
            </div>

            {submitting && (
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>{statusLabel || 'Working...'}</span>
                  {uploadPercent !== null && (
                    <span className="font-mono tabular-nums">{uploadPercent}%</span>
                  )}
                </div>
                {uploadPercent !== null && <Progress value={uploadPercent} />}
              </div>
            )}

            {error && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {error}
              </div>
            )}
          </form>
        </CardContent>
      </Card>

      <p className="mt-4 text-xs text-muted-foreground">
        No accounts or permanent storage: uploaded videos, audio extracts, and rendered clips stay in temporary workspace storage only for your session and are automatically deleted after download or expiry.
      </p>
    </div>
  );
}
