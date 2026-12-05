import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowLeft,
  Download,
  FileText,
  Film,
  Loader2,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { ClipEditorDialog } from '@/components/ClipEditorDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Progress } from '@/components/ui/progress';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/context/AuthContext';
import {
  downloadClipBundle,
  downloadSingleClip,
  getProjectDetail,
  renderBatchClips,
  renderSingleClip,
  startProjectAnalysis,
} from '@/lib/api';
import { formatDuration, formatTimestamp } from '@/lib/utils';
import type {
  AspectRatio,
  ClipItem,
  ExportResolution,
  ProjectItem,
  TranscriptItem,
} from '@/types/api';

const ACTIVE_PROJECT_STATUSES = new Set([
  'queued',
  'downloading',
  'probing',
  'extracting_audio',
  'transcribing',
  'analyzing',
]);

const STAGE_STEPS = [
  { key: 'downloading', label: 'Import video' },
  { key: 'probing', label: 'Inspect media' },
  { key: 'extracting_audio', label: 'Extract audio' },
  { key: 'transcribing', label: 'Transcribe speech' },
  { key: 'analyzing', label: 'Detect hooks' },
];

export function ProjectDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { user, loading: authLoading } = useAuth();

  const [project, setProject] = useState<ProjectItem | null>(null);
  const [transcript, setTranscript] = useState<TranscriptItem | null>(null);
  const [clips, setClips] = useState<ClipItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchRatio, setBatchRatio] = useState<AspectRatio>('9:16');
  const [batchResolution, setBatchResolution] = useState<ExportResolution>('1080p');
  const [batchCaptions, setBatchCaptions] = useState(true);
  const [batchBusy, setBatchBusy] = useState(false);
  const [bundleBusy, setBundleBusy] = useState<'subtitled' | 'clean' | null>(null);
  const [retrying, setRetrying] = useState(false);

  const [showTranscript, setShowTranscript] = useState(false);
  const [editingClip, setEditingClip] = useState<ClipItem | null>(null);

  const loadProject = useCallback(async () => {
    if (!id || !user) {
      setLoading(false);
      return;
    }
    try {
      const data = await getProjectDetail(id);
      setProject(data.project);
      setTranscript(data.transcript);
      setClips(data.clips);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load project.');
    } finally {
      setLoading(false);
    }
  }, [id, user]);

  useEffect(() => {
    if (!authLoading) {
      void loadProject();
    }
  }, [authLoading, loadProject]);

  const shouldPoll = useMemo(() => {
    if (!project) return false;
    if (ACTIVE_PROJECT_STATUSES.has(project.status)) return true;
    return clips.some((c) => c.status === 'queued' || c.status === 'rendering');
  }, [project, clips]);

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = setInterval(() => {
      void loadProject();
    }, 1500);
    return () => clearInterval(timer);
  }, [shouldPoll, loadProject]);

  const toggleSelect = (clipId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(clipId)) next.delete(clipId);
      else next.add(clipId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === clips.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(clips.map((c) => c.id)));
    }
  };

  const selectedClips = useMemo(
    () => clips.filter((c) => selectedIds.has(c.id)),
    [clips, selectedIds],
  );
  const allSelectedRendered =
    selectedClips.length > 0 && selectedClips.every((c) => c.status === 'ready' && c.output_path_clean);
  const anySelectedHasSubtitles =
    selectedClips.length > 0 && selectedClips.every((c) => Boolean(c.output_path_subtitled));

  const handleRetryAnalysis = async () => {
    if (!project) return;
    setActionError(null);
    setRetrying(true);
    try {
      const res = await startProjectAnalysis(project.id);
      setProject(res.project);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to retry analysis.');
    } finally {
      setRetrying(false);
    }
  };

  const handleRenderSingle = async (clipId: string) => {
    setActionError(null);
    try {
      const updated = await renderSingleClip(clipId);
      setClips((prev) => prev.map((c) => (c.id === updated.id ? { ...c, ...updated } : c)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to queue render.');
    }
  };

  const handleRenderBatch = async () => {
    if (selectedIds.size === 0) return;
    setActionError(null);
    setBatchBusy(true);
    try {
      const updatedList = await renderBatchClips({
        clipIds: [...selectedIds],
        aspect_ratio: batchRatio,
        resolution: batchResolution,
        captions_enabled: batchCaptions,
      });
      const map = new Map(updatedList.map((c) => [c.id, c]));
      setClips((prev) => prev.map((c) => (map.has(c.id) ? { ...c, ...map.get(c.id)! } : c)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to start batch render.');
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBundleDownload = async (variant: 'subtitled' | 'clean') => {
    if (selectedIds.size === 0) return;
    setActionError(null);
    setBundleBusy(variant);
    try {
      await downloadClipBundle([...selectedIds], variant);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to download ZIP archive.');
    } finally {
      setBundleBusy(null);
    }
  };

  const handleDownloadOne = async (clipId: string, variant: 'subtitled' | 'clean' | 'srt') => {
    setActionError(null);
    try {
      await downloadSingleClip(clipId, variant);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Download failed.');
    }
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-12">
        <Card>
          <CardContent className="flex items-center justify-between p-6">
            <p className="text-sm text-muted-foreground">Please sign in to access this project.</p>
            <Link to="/auth">
              <Button size="sm">Sign in</Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-10 text-xs text-muted-foreground">
        Loading project...
      </div>
    );
  }

  if (error || !project) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-10 space-y-4">
        <Link to="/" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to home
        </Link>
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          {error || 'Project not found.'}
        </div>
      </div>
    );
  }

  const isAnalyzing = ACTIVE_PROJECT_STATUSES.has(project.status);

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      {/* Top Breadcrumb & Project Metadata */}
      <div className="flex flex-col gap-3 border-b pb-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <Link
            to="/projects"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3 w-3" />
            Projects
          </Link>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight">{project.title}</h1>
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
          </div>
          <p className="text-xs text-muted-foreground">
            {project.source_type === 'url' ? project.source_url : project.original_filename}
            {project.duration_seconds ? ` · ${formatDuration(project.duration_seconds)}` : ''}
            {project.width && project.height ? ` · ${project.width}x${project.height}` : ''}
            {project.fps ? ` · ${project.fps} fps` : ''}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {transcript && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setShowTranscript((v) => !v)}
            >
              <FileText className="h-3.5 w-3.5" />
              {showTranscript ? 'Hide Transcript' : 'View Transcript'}
            </Button>
          )}
          {(project.status === 'failed' || project.status === 'pending_upload') && (
            <Button type="button" size="sm" disabled={retrying} onClick={() => void handleRetryAnalysis()}>
              <RefreshCw className="h-3.5 w-3.5" />
              {retrying ? 'Queueing...' : 'Retry Analysis'}
            </Button>
          )}
        </div>
      </div>

      {/* Analysis Progress State */}
      {isAnalyzing && (
        <Card className="mt-6">
          <CardContent className="space-y-4 p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin text-foreground" />
                <span className="text-sm font-medium">
                  {project.status_message || 'Analyzing video...'}
                </span>
              </div>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {project.progress}%
              </span>
            </div>

            <Progress value={project.progress} />

            <div className="grid grid-cols-2 gap-2 pt-1 sm:grid-cols-5">
              {STAGE_STEPS.map((step, idx) => {
                const currentIdx = STAGE_STEPS.findIndex((s) => s.key === project.status);
                const done = currentIdx > idx;
                const current = currentIdx === idx;
                return (
                  <div
                    key={step.key}
                    className={`rounded border px-2.5 py-1.5 text-xs ${
                      current
                        ? 'border-primary bg-secondary font-medium text-foreground'
                        : done
                          ? 'border-emerald-200 bg-emerald-50/70 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-300'
                          : 'text-muted-foreground'
                    }`}
                  >
                    {idx + 1}. {step.label}
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Project Error Banner */}
      {project.status === 'failed' && project.error_message && (
        <div className="mt-6 flex items-start justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p className="font-medium">Analysis failed</p>
              <p className="mt-0.5 text-xs">{project.error_message}</p>
            </div>
          </div>
          <Button type="button" variant="outline" size="sm" disabled={retrying} onClick={() => void handleRetryAnalysis()}>
            Retry
          </Button>
        </div>
      )}

      {actionError && (
        <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {actionError}
        </div>
      )}

      {/* Optional Transcript Drawer */}
      {showTranscript && transcript && (
        <Card className="mt-5">
          <CardContent className="p-4 space-y-2">
            <div className="flex items-center justify-between border-b pb-2">
              <span className="text-xs font-semibold">
                Speech Transcript ({transcript.provider}
                {transcript.language ? ` · ${transcript.language}` : ''})
              </span>
              <span className="text-xs text-muted-foreground">
                {transcript.segments.length} segments
              </span>
            </div>
            <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1 text-xs">
              {transcript.segments.map((seg) => (
                <div key={seg.id} className="grid grid-cols-[72px_1fr] gap-2">
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {formatTimestamp(seg.start)}
                  </span>
                  <span>{seg.text}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Detected Clips List */}
      {project.status === 'ready' && (
        <section className="mt-6 space-y-4">
          {/* Batch Selection & Export Controls */}
          <div className="flex flex-col gap-3 rounded-md border bg-card p-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <Checkbox
                id="select-all-clips"
                checked={clips.length > 0 && selectedIds.size === clips.length}
                onCheckedChange={toggleSelectAll}
              />
              <label htmlFor="select-all-clips" className="cursor-pointer text-xs font-medium">
                {selectedIds.size === 0
                  ? `${clips.length} detected clips`
                  : `${selectedIds.size} of ${clips.length} selected`}
              </label>
            </div>

            {selectedIds.size > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={batchRatio}
                  onChange={(e) => setBatchRatio(e.target.value as AspectRatio)}
                  className="h-8 text-xs"
                  aria-label="Batch aspect ratio"
                >
                  <option value="9:16">9:16 Vertical</option>
                  <option value="16:9">16:9 Landscape</option>
                  <option value="1:1">1:1 Square</option>
                </Select>

                <Select
                  value={batchResolution}
                  onChange={(e) => setBatchResolution(e.target.value as ExportResolution)}
                  className="h-8 text-xs"
                  aria-label="Batch resolution"
                >
                  <option value="1080p">1080p</option>
                  <option value="720p">720p</option>
                </Select>

                <label className="flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs">
                  <span>Captions</span>
                  <Switch checked={batchCaptions} onCheckedChange={setBatchCaptions} />
                </label>

                <Button
                  type="button"
                  size="sm"
                  disabled={batchBusy}
                  onClick={() => void handleRenderBatch()}
                >
                  {batchBusy ? 'Queueing...' : `Generate Selected (${selectedIds.size})`}
                </Button>

                {allSelectedRendered && (
                  <>
                    {anySelectedHasSubtitles && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={bundleBusy !== null}
                        onClick={() => void handleBundleDownload('subtitled')}
                      >
                        <Download className="h-3.5 w-3.5" />
                        {bundleBusy === 'subtitled' ? 'Zipping...' : 'Download All (Subtitles)'}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={bundleBusy !== null}
                      onClick={() => void handleBundleDownload('clean')}
                    >
                      <Download className="h-3.5 w-3.5" />
                      {bundleBusy === 'clean' ? 'Zipping...' : 'Download All (Clean)'}
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>

          {clips.length === 0 ? (
            <Card>
              <CardContent className="p-6 text-center text-xs text-muted-foreground">
                No clips were detected for this project.
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {clips.map((clip) => {
                const isRendering = clip.status === 'queued' || clip.status === 'rendering';
                const clipDuration = clip.end_time - clip.start_time;

                return (
                  <Card key={clip.id}>
                    <CardContent className="p-4">
                      <div className="flex flex-col gap-4 sm:flex-row">
                        {/* Selection + Thumbnail */}
                        <div className="flex items-start gap-3">
                          <Checkbox
                            checked={selectedIds.has(clip.id)}
                            onCheckedChange={() => toggleSelect(clip.id)}
                            aria-label={`Select ${clip.title}`}
                            className="mt-1"
                          />

                          <button
                            type="button"
                            onClick={() => setEditingClip(clip)}
                            className="group relative h-24 w-36 shrink-0 overflow-hidden rounded border bg-muted text-left"
                            title="Preview & edit clip"
                          >
                            {clip.thumbnail_url ? (
                              <img
                                src={clip.thumbnail_url}
                                alt={clip.title}
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center">
                                <Film className="h-5 w-5 text-muted-foreground" />
                              </div>
                            )}
                            <span className="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] text-white tabular-nums">
                              {formatDuration(clipDuration)}
                            </span>
                          </button>
                        </div>

                        {/* Clip Details */}
                        <div className="min-w-0 flex-1 space-y-2">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div>
                              <h3 className="text-sm font-semibold leading-snug">{clip.title}</h3>
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                <span className="font-mono tabular-nums">
                                  {formatTimestamp(clip.start_time)} – {formatTimestamp(clip.end_time)}
                                </span>
                                <span>·</span>
                                <span>{clip.aspect_ratio}</span>
                                <span>·</span>
                                <span>{clip.resolution}</span>
                                <span>·</span>
                                <span className="capitalize">{clip.category}</span>
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5">
                              <Badge variant="outline" className="gap-1 font-mono tabular-nums">
                                <Sparkles className="h-3 w-3" />
                                {clip.score}/100
                              </Badge>
                              <Badge
                                variant={
                                  clip.status === 'ready'
                                    ? 'success'
                                    : clip.status === 'failed'
                                      ? 'destructive'
                                      : 'secondary'
                                }
                              >
                                {clip.status}
                              </Badge>
                            </div>
                          </div>

                          <p className="text-xs text-foreground/90">{clip.description}</p>
                          <p className="text-xs text-muted-foreground">
                            <span className="font-medium text-foreground/80">Why this hook works:</span>{' '}
                            {clip.hook_explanation}
                          </p>

                          {isRendering && (
                            <div className="space-y-1 pt-1">
                              <div className="flex items-center justify-between text-xs text-muted-foreground">
                                <span>
                                  {clip.status === 'queued' ? 'Queued for FFmpeg...' : 'Rendering MP4...'}
                                </span>
                                <span className="font-mono tabular-nums">{clip.render_progress}%</span>
                              </div>
                              <Progress value={clip.render_progress} />
                            </div>
                          )}

                          {clip.status === 'failed' && clip.render_error && (
                            <p className="text-xs text-destructive">Render failed: {clip.render_error}</p>
                          )}

                          {/* Actions */}
                          <div className="flex flex-wrap items-center gap-2 pt-1">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setEditingClip(clip)}
                            >
                              <Play className="h-3.5 w-3.5" />
                              Preview
                            </Button>

                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setEditingClip(clip)}
                            >
                              <SlidersHorizontal className="h-3.5 w-3.5" />
                              Edit
                            </Button>

                            <Button
                              type="button"
                              size="sm"
                              disabled={isRendering}
                              onClick={() => void handleRenderSingle(clip.id)}
                            >
                              {isRendering ? (
                                <>
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  Rendering...
                                </>
                              ) : clip.status === 'ready' ? (
                                'Re-generate Clip'
                              ) : (
                                'Generate Clip'
                              )}
                            </Button>

                            {clip.status === 'ready' && (
                              <>
                                {clip.output_path_subtitled && (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => void handleDownloadOne(clip.id, 'subtitled')}
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                    MP4 (Subtitles)
                                  </Button>
                                )}
                                {clip.output_path_clean && (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => void handleDownloadOne(clip.id, 'clean')}
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                    MP4 (No Subtitles)
                                  </Button>
                                )}
                                {clip.output_srt_path && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => void handleDownloadOne(clip.id, 'srt')}
                                  >
                                    SRT
                                  </Button>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </section>
      )}

      <ClipEditorDialog
        clip={editingClip}
        sourceVideoUrl={project.source_video_url || null}
        sourceDuration={project.duration_seconds || 0}
        open={editingClip !== null}
        onOpenChange={(open) => {
          if (!open) setEditingClip(null);
        }}
        onClipUpdated={(updated) => {
          setClips((prev) => prev.map((c) => (c.id === updated.id ? { ...c, ...updated } : c)));
          setEditingClip((prev) => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
        }}
      />
    </div>
  );
}
