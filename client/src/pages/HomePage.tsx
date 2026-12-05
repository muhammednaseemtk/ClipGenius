import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  Download,
  FileVideo,
  Film,
  Link2,
  Loader2,
  Upload,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAuth } from '@/context/AuthContext';
import {
  ApiError,
  createProjectFromUrl,
  downloadSingleClip,
  fetchHealth,
  initVideoUpload,
  listGeneratedClips,
  listProjects,
  startProjectAnalysis,
  uploadFileWithProgress,
} from '@/lib/api';
import { cn, formatBytes, formatDuration } from '@/lib/utils';
import type { ClipItem, HealthResponse, ProjectItem } from '@/types/api';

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
  const { user, loading: authLoading } = useAuth();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [mode, setMode] = useState<'upload' | 'url'>('upload');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [videoUrl, setVideoUrl] = useState('');
  const [projectTitle, setProjectTitle] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [statusLabel, setStatusLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [recentProjects, setRecentProjects] = useState<ProjectItem[]>([]);
  const [recentClips, setRecentClips] = useState<ClipItem[]>([]);
  const [loadingLists, setLoadingLists] = useState(false);

  const loadData = useCallback(async () => {
    if (!user) {
      setRecentProjects([]);
      setRecentClips([]);
      return;
    }
    setLoadingLists(true);
    try {
      const [projects, clips] = await Promise.all([
        listProjects(),
        listGeneratedClips(),
      ]);
      setRecentProjects(projects.slice(0, 6));
      setRecentClips(clips.slice(0, 6));
    } catch {
      // ignore initial list load errors when unconfigured
    } finally {
      setLoadingLists(false);
    }
  }, [user]);

  useEffect(() => {
    fetchHealth().then(setHealth).catch(() => {});
  }, []);

  useEffect(() => {
    if (!authLoading) {
      void loadData();
    }
  }, [authLoading, loadData]);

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
    if (!projectTitle.trim()) {
      setProjectTitle(file.name.replace(/\.[^.]+$/, ''));
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const dropped = e.dataTransfer.files?.[0] || null;
    handleFileSelect(dropped);
  };

  const handleAnalyse = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!user) {
      navigate('/auth');
      return;
    }

    if (mode === 'upload') {
      if (!selectedFile) {
        setError('Please select a video file to analyze.');
        return;
      }

      setSubmitting(true);
      setUploadPercent(0);
      setStatusLabel('Preparing upload...');

      try {
        const initRes = await initVideoUpload({
          filename: selectedFile.name,
          contentType: selectedFile.type || 'video/mp4',
          sizeBytes: selectedFile.size,
          title: projectTitle.trim() || undefined,
        });

        setStatusLabel('Uploading video...');
        await uploadFileWithProgress(initRes.upload.signedUrl, selectedFile, (pct) => {
          setUploadPercent(pct);
        });

        setStatusLabel('Queueing AI analysis...');
        await startProjectAnalysis(initRes.project.id);
        navigate(`/projects/${initRes.project.id}`);
      } catch (err) {
        if (err instanceof ApiError && err.missing?.length) {
          setError(`${err.message} (Missing: ${err.missing.join(', ')})`);
        } else {
          setError(err instanceof Error ? err.message : 'Failed to upload and analyze video.');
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
    setStatusLabel('Validating URL and queueing analysis...');
    try {
      const res = await createProjectFromUrl(trimmedUrl, projectTitle.trim() || undefined);
      navigate(`/projects/${res.project.id}`);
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

  const missingBackendServices = health && !health.ok;

  return (
    <div className="mx-auto max-w-4xl px-4 py-10 sm:px-6">
      {/* Minimal Hero */}
      <section className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          Turn Long Videos Into Short Clips
        </h1>
        <p className="text-sm text-muted-foreground">
          Upload a video or paste a supported video URL. AI transcribes speech, finds the best hooks, and exports clips with FFmpeg.
        </p>
      </section>

      {missingBackendServices && (
        <div className="mt-5 flex items-start justify-between gap-3 rounded-md border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p className="font-medium">Backend services require configuration before analysis can run.</p>
              <p className="mt-0.5 text-amber-800/90 dark:text-amber-300/90">
                {!health.services.supabase.configured && `Supabase missing (${health.services.supabase.missing.join(', ')}). `}
                {(!health.services.redis.configured || !health.services.redis.connected) &&
                  `Redis queue unavailable (${health.services.redis.error || 'not configured'}). `}
                {!health.services.ai.configured &&
                  `AI provider "${health.services.ai.provider}" missing (${health.services.ai.missing.join(', ')}).`}
              </p>
            </div>
          </div>
          <Link to="/settings" className="shrink-0 font-medium underline">
            Check Settings
          </Link>
        </div>
      )}

      {/* Primary Workflow Card */}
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
                    'flex cursor-pointer flex-col items-center justify-center rounded-md border border-dashed px-4 py-8 text-center transition-colors',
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
                        {health ? ` up to ${formatBytes(health.limits.maxUploadBytes)}` : ''}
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
                <Label htmlFor="project-title">Project Title (optional)</Label>
                <Input
                  id="project-title"
                  placeholder="e.g. Founder Interview Episode 12"
                  value={projectTitle}
                  onChange={(e) => setProjectTitle(e.target.value)}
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

      {/* Recent Projects */}
      <section className="mt-10 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Recent projects</h2>
          {user && recentProjects.length > 0 && (
            <Link to="/projects" className="text-xs text-muted-foreground hover:text-foreground">
              View all
            </Link>
          )}
        </div>

        {!user ? (
          <Card>
            <CardContent className="flex items-center justify-between p-4 text-xs text-muted-foreground">
              <span>Sign in to save projects, analyze videos, and manage generated clips.</span>
              <Link to="/auth">
                <Button size="sm" variant="outline">Sign in</Button>
              </Link>
            </CardContent>
          </Card>
        ) : loadingLists ? (
          <p className="text-xs text-muted-foreground">Loading projects...</p>
        ) : recentProjects.length === 0 ? (
          <Card>
            <CardContent className="p-4 text-xs text-muted-foreground">
              No projects yet. Upload a video or paste a URL above to detect your first clips.
            </CardContent>
          </Card>
        ) : (
          <div className="divide-y rounded-md border bg-card">
            {recentProjects.map((project) => (
              <Link
                key={project.id}
                to={`/projects/${project.id}`}
                className="flex items-center justify-between gap-4 p-3 transition-colors hover:bg-accent/40"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="h-10 w-16 shrink-0 overflow-hidden rounded border bg-muted">
                    {project.thumbnail_url ? (
                      <img
                        src={project.thumbnail_url}
                        alt={project.title}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center">
                        <Film className="h-4 w-4 text-muted-foreground" />
                      </div>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{project.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {project.source_type === 'url' ? 'URL import' : 'Uploaded video'}
                      {project.duration_seconds ? ` · ${formatDuration(project.duration_seconds)}` : ''}
                      {typeof project.clip_count === 'number' ? ` · ${project.clip_count} clips` : ''}
                    </p>
                  </div>
                </div>

                <Badge
                  variant={
                    project.status === 'ready'
                      ? 'success'
                      : project.status === 'failed'
                        ? 'destructive'
                        : 'secondary'
                  }
                >
                  {project.status}
                </Badge>
              </Link>
            ))}
          </div>
        )}
      </section>

      {/* Previously Generated Clips */}
      {user && (
        <section className="mt-8 space-y-3">
          <h2 className="text-sm font-semibold">Previously generated clips</h2>
          {recentClips.length === 0 ? (
            <Card>
              <CardContent className="p-4 text-xs text-muted-foreground">
                No rendered MP4 clips yet. Open a project and click Generate Clip on any detected moment.
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {recentClips.map((clip) => (
                <Card key={clip.id} className="overflow-hidden">
                  <div className="flex items-center gap-3 p-3">
                    <div className="h-16 w-14 shrink-0 overflow-hidden rounded border bg-muted">
                      {clip.thumbnail_url ? (
                        <img
                          src={clip.thumbnail_url}
                          alt={clip.title}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center">
                          <Film className="h-4 w-4 text-muted-foreground" />
                        </div>
                      )}
                    </div>

                    <div className="min-w-0 flex-1 space-y-1">
                      <Link
                        to={`/projects/${clip.project_id}`}
                        className="block truncate text-sm font-medium hover:underline"
                      >
                        {clip.title}
                      </Link>
                      <p className="text-xs text-muted-foreground">
                        {formatDuration(clip.end_time - clip.start_time)} · {clip.aspect_ratio} · {clip.resolution}
                      </p>
                      <div className="flex items-center gap-2 pt-0.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            void downloadSingleClip(
                              clip.id,
                              clip.output_path_subtitled ? 'subtitled' : 'clean',
                            )
                          }
                        >
                          <Download className="h-3 w-3" />
                          Download MP4
                        </Button>
                        <Link to={`/projects/${clip.project_id}`} className="text-xs text-muted-foreground hover:text-foreground">
                          Open
                        </Link>
                      </div>
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
