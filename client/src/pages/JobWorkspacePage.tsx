import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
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
  Trash2,
} from 'lucide-react';
import { ClipEditorDialog } from '@/components/ClipEditorDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Progress } from '@/components/ui/progress';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  deleteJobWorkspace,
  downloadClipBundle,
  getJobDetail,
  renderBatchClips,
  renderSingleClip,
  resolveApiUrl,
  retryJobAnalysis,
  triggerSingleClipDownload,
} from '@/lib/api';
import { formatDuration, formatTimestamp } from '@/lib/utils';
import type {
  AspectRatio,
  ClipItem,
  ExportResolution,
  VideoJobItem,
} from '@/types/api';

const ACTIVE_JOB_STATUSES = new Set([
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

export function JobWorkspacePage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();

  const [job, setJob] = useState<VideoJobItem | null>(null);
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
  const [deleting, setDeleting] = useState(false);

  const [showTranscript, setShowTranscript] = useState(false);
  const [editingClipId, setEditingClipId] = useState<string | null>(null);

  const loadJob = useCallback(async () => {
    if (!id) {
      setLoading(false);
      return;
    }
    try {
      const data = await getJobDetail(id);
      setJob(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load video session.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void loadJob();
  }, [loadJob]);

  const clips = useMemo(() => job?.clips ?? [], [job]);

  const editingClip = useMemo(
    () => clips.find((c) => c.id === editingClipId) ?? null,
    [clips, editingClipId],
  );

  const shouldPoll = useMemo(() => {
    if (!job) return false;
    if (ACTIVE_JOB_STATUSES.has(job.status)) return true;
    return job.clips.some((c) => c.status === 'queued' || c.status === 'rendering');
  }, [job]);

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = setInterval(() => {
      void loadJob();
    }, 1500);
    return () => clearInterval(timer);
  }, [shouldPoll, loadJob]);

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
    selectedClips.length > 0 &&
    selectedClips.every((c) => c.status === 'ready' && Boolean(c.output_clean_filename));
  const anySelectedHasSubtitles =
    selectedClips.length > 0 && selectedClips.some((c) => Boolean(c.output_subtitled_filename));

  const updateClipInState = (updated: ClipItem) => {
    setJob((prev) =>
      prev
        ? { ...prev, clips: prev.clips.map((c) => (c.id === updated.id ? { ...c, ...updated } : c)) }
        : prev,
    );
  };

  const handleRetryAnalysis = async () => {
    if (!job) return;
    setActionError(null);
    setRetrying(true);
    try {
      const updated = await retryJobAnalysis(job.id);
      setJob(updated);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to retry analysis.');
    } finally {
      setRetrying(false);
    }
  };

  const handleDeleteWorkspace = async () => {
    if (!job) return;
    if (!window.confirm('Delete temporary source video and all generated clips now?')) return;
    setDeleting(true);
    try {
      await deleteJobWorkspace(job.id);
      navigate('/');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete temporary files.');
      setDeleting(false);
    }
  };

  const handleRenderSingle = async (clipId: string) => {
    if (!job) return;
    setActionError(null);
    try {
      const updated = await renderSingleClip(job.id, clipId);
      updateClipInState(updated);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to queue render.');
    }
  };

  const handleRenderBatch = async () => {
    if (!job || selectedIds.size === 0) return;
    setActionError(null);
    setBatchBusy(true);
    try {
      const updatedList = await renderBatchClips(job.id, {
        clipIds: [...selectedIds],
        aspect_ratio: batchRatio,
        resolution: batchResolution,
        captions_enabled: batchCaptions,
      });
      const map = new Map(updatedList.map((c) => [c.id, c]));
      setJob((prev) =>
        prev
          ? {
              ...prev,
              clips: prev.clips.map((c) => (map.has(c.id) ? { ...c, ...map.get(c.id)! } : c)),
            }
          : prev,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to start batch render.');
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBundleDownload = async (variant: 'subtitled' | 'clean') => {
    if (!job || selectedIds.size === 0) return;
    setActionError(null);
    setBundleBusy(variant);
    try {
      await downloadClipBundle(job.id, [...selectedIds], variant);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to download ZIP archive.');
    } finally {
      setBundleBusy(null);
    }
  };

  const handleDownloadOne = (clipId: string, variant: 'subtitled' | 'clean' | 'srt') => {
    if (!job) return;
    setActionError(null);
    try {
      triggerSingleClipDownload(job.id, clipId, variant);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Download failed.');
    }
  };

  if (loading) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-10 text-xs text-muted-foreground">
        Loading video session...
      </div>
    );
  }

  if (error || !job) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-10 space-y-4">
        <Link to="/" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" />
          Upload another video
        </Link>
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          {error || 'Temporary video session not found or already cleaned up.'}
        </div>
      </div>
    );
  }

  const isAnalyzing = ACTIVE_JOB_STATUSES.has(job.status);
  const minsLeft = Math.max(1, Math.round((job.expires_at - Date.now()) / 60000));

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      {/* Top Header */}
      <div className="flex flex-col gap-3 border-b pb-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <Link
            to="/"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3 w-3" />
            New Video
          </Link>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight">{job.title}</h1>
            <Badge
              variant={
                job.status === 'ready'
                  ? 'success'
                  : job.status === 'failed'
                    ? 'destructive'
                    : 'secondary'
              }
            >
              {job.status}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {job.source_type === 'url' ? job.source_url : job.original_filename}
            {job.duration_seconds ? ` · ${formatDuration(job.duration_seconds)}` : ''}
            {job.width && job.height ? ` · ${job.width}x${job.height}` : ''}
            {job.fps ? ` · ${job.fps} fps` : ''}
            {` · auto-deletes in ~${minsLeft}m`}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {job.transcript && (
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
          {job.status === 'failed' && (
            <Button type="button" size="sm" disabled={retrying} onClick={() => void handleRetryAnalysis()}>
              <RefreshCw className="h-3.5 w-3.5" />
              {retrying ? 'Queueing...' : 'Retry Analysis'}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={deleting}
            onClick={() => void handleDeleteWorkspace()}
            title="Delete temporary files immediately"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear Files
          </Button>
        </div>
      </div>

      {/* Analysis Progress */}
      {isAnalyzing && (
        <Card className="mt-6">
          <CardContent className="space-y-4 p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin text-foreground" />
                <span className="text-sm font-medium">
                  {job.status_message || 'Analyzing video...'}
                </span>
              </div>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {job.progress}%
              </span>
            </div>

            <Progress value={job.progress} />

            <div className="grid grid-cols-2 gap-2 pt-1 sm:grid-cols-5">
              {STAGE_STEPS.map((step, idx) => {
                const currentIdx = STAGE_STEPS.findIndex((s) => s.key === job.status);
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

      {/* Error State */}
      {job.status === 'failed' && job.error_message && (
        <div className="mt-6 flex items-start justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p className="font-medium">Analysis failed</p>
              <p className="mt-0.5 text-xs">{job.error_message}</p>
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

      {/* Transcript Drawer */}
      {showTranscript && job.transcript && (
        <Card className="mt-5">
          <CardContent className="p-4 space-y-2">
            <div className="flex items-center justify-between border-b pb-2">
              <span className="text-xs font-semibold">
                Speech Transcript ({job.transcript.provider}
                {job.transcript.language ? ` · ${job.transcript.language}` : ''})
              </span>
              <span className="text-xs text-muted-foreground">
                {job.transcript.segments.length} segments
              </span>
            </div>
            <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1 text-xs">
              {job.transcript.segments.map((seg) => (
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

      {/* Detected Clips */}
      {job.status === 'ready' && (
        <section className="mt-6 space-y-4">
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
                No clips were detected for this video.
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {clips.map((clip) => {
                const isRendering = clip.status === 'queued' || clip.status === 'rendering';
                const clipDuration = clip.end_time - clip.start_time;
                const thumbSrc = resolveApiUrl(clip.thumbnail_url);

                return (
                  <Card key={clip.id}>
                    <CardContent className="p-4">
                      <div className="flex flex-col gap-4 sm:flex-row">
                        <div className="flex items-start gap-3">
                          <Checkbox
                            checked={selectedIds.has(clip.id)}
                            onCheckedChange={() => toggleSelect(clip.id)}
                            aria-label={`Select ${clip.title}`}
                            className="mt-1"
                          />

                          <button
                            type="button"
                            onClick={() => setEditingClipId(clip.id)}
                            className="group relative h-24 w-36 shrink-0 overflow-hidden rounded border bg-muted text-left"
                            title="Preview & edit clip"
                          >
                            {thumbSrc ? (
                              <img
                                src={thumbSrc}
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

                          <div className="flex flex-wrap items-center gap-2 pt-1">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setEditingClipId(clip.id)}
                            >
                              <Play className="h-3.5 w-3.5" />
                              Preview
                            </Button>

                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setEditingClipId(clip.id)}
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
                                {clip.output_subtitled_filename && (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => handleDownloadOne(clip.id, 'subtitled')}
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                    MP4 (Subtitles)
                                  </Button>
                                )}
                                {clip.output_clean_filename && (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => handleDownloadOne(clip.id, 'clean')}
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                    MP4 (No Subtitles)
                                  </Button>
                                )}
                                {clip.output_srt_filename && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => handleDownloadOne(clip.id, 'srt')}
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
        jobId={job.id}
        clip={editingClip}
        sourceVideoUrl={job.source_video_url}
        sourceDuration={job.duration_seconds || 0}
        open={editingClip !== null}
        onOpenChange={(open) => {
          if (!open) setEditingClipId(null);
        }}
        onClipUpdated={updateClipInState}
      />
    </div>
  );
}
