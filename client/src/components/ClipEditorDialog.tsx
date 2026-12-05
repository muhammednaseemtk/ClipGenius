import { useEffect, useMemo, useRef, useState } from 'react';
import { Play, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { renderSingleClip, resolveApiUrl, updateClip } from '@/lib/api';
import { cn, formatTimestamp } from '@/lib/utils';
import type { AspectRatio, ClipItem, ExportResolution, SubtitleCue } from '@/types/api';

interface ClipEditorDialogProps {
  jobId: string;
  clip: ClipItem | null;
  sourceVideoUrl: string | null;
  sourceDuration: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onClipUpdated: (clip: ClipItem) => void;
}

export function ClipEditorDialog({
  jobId,
  clip,
  sourceVideoUrl,
  sourceDuration,
  open,
  onOpenChange,
  onClipUpdated,
}: ClipEditorDialogProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [title, setTitle] = useState('');
  const [startTime, setStartTime] = useState(0);
  const [endTime, setEndTime] = useState(10);
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('9:16');
  const [resolution, setResolution] = useState<ExportResolution>('1080p');
  const [captionsEnabled, setCaptionsEnabled] = useState(true);
  const [subtitles, setSubtitles] = useState<SubtitleCue[]>([]);
  const [previewMode, setPreviewMode] = useState<'source' | 'rendered'>('source');
  const [currentPlayhead, setCurrentPlayhead] = useState(0);
  const [saving, setSaving] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clipId = clip?.id ?? null;

  useEffect(() => {
    if (!clip) return;
    setTitle(clip.title);
    setStartTime(Number(clip.start_time.toFixed(1)));
    setEndTime(Number(clip.end_time.toFixed(1)));
    setAspectRatio(clip.aspect_ratio);
    setResolution(clip.resolution);
    setCaptionsEnabled(clip.captions_enabled);
    setSubtitles(clip.subtitles || []);
    setError(null);

    const hasRendered = Boolean(
      (clip.captions_enabled ? clip.subtitled_video_url : clip.clean_video_url) ||
        clip.clean_video_url,
    );
    setPreviewMode(hasRendered ? 'rendered' : 'source');
    setCurrentPlayhead(clip.start_time);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipId, open]);

  const resolvedSourceUrl = resolveApiUrl(sourceVideoUrl);

  const renderedUrl = useMemo(() => {
    if (!clip) return null;
    const raw =
      captionsEnabled && clip.subtitled_video_url
        ? clip.subtitled_video_url
        : clip.clean_video_url || clip.subtitled_video_url || null;
    return resolveApiUrl(raw);
  }, [clip, captionsEnabled]);

  const activeCaptionText = useMemo(() => {
    if (!captionsEnabled || previewMode !== 'source') return null;
    const relTime = Math.max(0, currentPlayhead - startTime);
    const match = subtitles.find((cue) => relTime >= cue.start && relTime <= cue.end);
    return match?.text || null;
  }, [captionsEnabled, previewMode, currentPlayhead, startTime, subtitles]);

  const clipDuration = Math.max(0, endTime - startTime);
  const maxDuration = sourceDuration > 0 ? sourceDuration : Math.max(endTime, 1);

  const handlePreviewSegment = () => {
    setPreviewMode('source');
    setTimeout(() => {
      const vid = videoRef.current;
      if (!vid) return;
      vid.currentTime = startTime;
      void vid.play().catch(() => {});
    }, 50);
  };

  const handleTimeUpdate = () => {
    const vid = videoRef.current;
    if (!vid) return;
    setCurrentPlayhead(vid.currentTime);
    if (previewMode === 'source' && vid.currentTime >= endTime) {
      vid.pause();
      vid.currentTime = startTime;
    }
  };

  const adjustTimestamp = (field: 'start' | 'end', delta: number) => {
    if (field === 'start') {
      const next = Math.max(0, Math.min(endTime - 1, Number((startTime + delta).toFixed(1))));
      setStartTime(next);
    } else {
      const next = Math.min(maxDuration, Math.max(startTime + 1, Number((endTime + delta).toFixed(1))));
      setEndTime(next);
    }
  };

  const setFromPlayhead = (field: 'start' | 'end') => {
    const vid = videoRef.current;
    if (!vid || previewMode !== 'source') return;
    const t = Number(vid.currentTime.toFixed(1));
    if (field === 'start') {
      setStartTime(Math.max(0, Math.min(endTime - 1, t)));
    } else {
      setEndTime(Math.min(maxDuration, Math.max(startTime + 1, t)));
    }
  };

  const validateBeforeSave = (): string | null => {
    if (!title.trim()) return 'Clip title is required.';
    if (startTime < 0 || endTime <= startTime) {
      return 'End time must be greater than start time.';
    }
    if (endTime - startTime < 1) {
      return 'Clip duration must be at least 1.0 second.';
    }
    if (sourceDuration > 0 && endTime > sourceDuration + 0.1) {
      return `End time cannot exceed source video duration (${sourceDuration.toFixed(1)}s).`;
    }
    return null;
  };

  const handleSave = async (triggerRender = false, syncSubtitles = false) => {
    if (!clip) return;
    const validationErr = validateBeforeSave();
    if (validationErr) {
      setError(validationErr);
      return;
    }

    setError(null);
    if (triggerRender) setRendering(true);
    else setSaving(true);

    try {
      const updated = await updateClip(jobId, clip.id, {
        title: title.trim(),
        start_time: startTime,
        end_time: endTime,
        aspect_ratio: aspectRatio,
        resolution,
        captions_enabled: captionsEnabled,
        subtitles: syncSubtitles ? undefined : subtitles,
        syncSubtitles,
      });

      let finalClip = updated;
      if (triggerRender) {
        finalClip = await renderSingleClip(jobId, updated.id);
      }

      onClipUpdated(finalClip);
      if (syncSubtitles) {
        setSubtitles(finalClip.subtitles || []);
      }
      if (triggerRender) {
        onOpenChange(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save clip changes.');
    } finally {
      setSaving(false);
      setRendering(false);
    }
  };

  const updateCue = (idx: number, patch: Partial<SubtitleCue>) => {
    setSubtitles((prev) =>
      prev.map((cue, i) => (i === idx ? { ...cue, ...patch } : cue)),
    );
  };

  const removeCue = (idx: number) => {
    setSubtitles((prev) => prev.filter((_, i) => i !== idx));
  };

  const addCue = () => {
    const lastEnd = subtitles.length > 0 ? subtitles[subtitles.length - 1]!.end : 0;
    const start = Math.min(Math.max(0, lastEnd), Math.max(0, clipDuration - 0.5));
    const end = Math.min(clipDuration, Number((start + 2).toFixed(1)));
    setSubtitles((prev) => [
      ...prev,
      {
        id: `cue-${Date.now()}`,
        start: Number(start.toFixed(1)),
        end: Number(end.toFixed(1)),
        text: 'New subtitle line',
      },
    ]);
  };

  if (!clip) return null;

  const previewFrameClass =
    aspectRatio === '9:16'
      ? 'aspect-[9/16] max-h-[380px]'
      : aspectRatio === '1:1'
        ? 'aspect-square max-h-[360px]'
        : 'aspect-video w-full';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>Edit Clip</DialogTitle>
        </DialogHeader>

        {error && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="grid gap-6 md:grid-cols-[320px_1fr]">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex rounded-md border bg-muted p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setPreviewMode('source')}
                  className={cn(
                    'rounded-sm px-2.5 py-1 transition-colors',
                    previewMode === 'source' ? 'bg-background font-medium text-foreground' : 'text-muted-foreground',
                  )}
                >
                  Trim Preview
                </button>
                <button
                  type="button"
                  disabled={!renderedUrl}
                  onClick={() => setPreviewMode('rendered')}
                  className={cn(
                    'rounded-sm px-2.5 py-1 transition-colors disabled:opacity-40',
                    previewMode === 'rendered' ? 'bg-background font-medium text-foreground' : 'text-muted-foreground',
                  )}
                >
                  Rendered MP4
                </button>
              </div>

              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {clipDuration.toFixed(1)}s
              </span>
            </div>

            <div className="flex items-center justify-center rounded-md border bg-zinc-950 p-3 min-h-[260px]">
              {previewMode === 'rendered' && renderedUrl ? (
                <video
                  key={`rendered-${renderedUrl}`}
                  src={renderedUrl}
                  controls
                  className={cn('rounded-sm bg-black object-contain', previewFrameClass)}
                />
              ) : resolvedSourceUrl ? (
                <div className={cn('relative overflow-hidden rounded-sm bg-black', previewFrameClass)}>
                  <video
                    ref={videoRef}
                    key={`source-${resolvedSourceUrl}`}
                    src={resolvedSourceUrl}
                    controls
                    onTimeUpdate={handleTimeUpdate}
                    onLoadedMetadata={() => {
                      if (videoRef.current) videoRef.current.currentTime = startTime;
                    }}
                    className="h-full w-full object-cover"
                  />
                  {activeCaptionText && (
                    <div className="pointer-events-none absolute inset-x-3 bottom-12 flex justify-center">
                      <span className="rounded bg-black/75 px-2 py-1 text-center text-xs font-semibold text-white">
                        {activeCaptionText}
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-xs text-zinc-400">Source video preview unavailable.</p>
              )}
            </div>

            {previewMode === 'source' && resolvedSourceUrl && (
              <Button type="button" variant="outline" size="sm" onClick={handlePreviewSegment}>
                <Play className="h-3.5 w-3.5" />
                Play Selected Segment ({formatTimestamp(startTime)} – {formatTimestamp(endTime)})
              </Button>
            )}
          </div>

          <div className="flex flex-col gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="clip-title">Clip Title</Label>
              <Input
                id="clip-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={200}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="clip-start">Start Time (sec)</Label>
                  {previewMode === 'source' && (
                    <button
                      type="button"
                      onClick={() => setFromPlayhead('start')}
                      className="text-[11px] text-muted-foreground underline hover:text-foreground"
                    >
                      Use playhead
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  <Button type="button" variant="outline" size="sm" onClick={() => adjustTimestamp('start', -0.5)}>
                    -0.5s
                  </Button>
                  <Input
                    id="clip-start"
                    type="number"
                    step="0.1"
                    min={0}
                    max={Math.max(0, endTime - 1)}
                    value={startTime}
                    onChange={(e) => setStartTime(Number(e.target.value))}
                    className="font-mono tabular-nums"
                  />
                  <Button type="button" variant="outline" size="sm" onClick={() => adjustTimestamp('start', 0.5)}>
                    +0.5s
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="clip-end">End Time (sec)</Label>
                  {previewMode === 'source' && (
                    <button
                      type="button"
                      onClick={() => setFromPlayhead('end')}
                      className="text-[11px] text-muted-foreground underline hover:text-foreground"
                    >
                      Use playhead
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  <Button type="button" variant="outline" size="sm" onClick={() => adjustTimestamp('end', -0.5)}>
                    -0.5s
                  </Button>
                  <Input
                    id="clip-end"
                    type="number"
                    step="0.1"
                    min={startTime + 1}
                    max={maxDuration}
                    value={endTime}
                    onChange={(e) => setEndTime(Number(e.target.value))}
                    className="font-mono tabular-nums"
                  />
                  <Button type="button" variant="outline" size="sm" onClick={() => adjustTimestamp('end', 0.5)}>
                    +0.5s
                  </Button>
                </div>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label>Aspect Ratio</Label>
                <div className="grid grid-cols-3 gap-1">
                  {(['9:16', '16:9', '1:1'] as AspectRatio[]).map((ratio) => (
                    <button
                      key={ratio}
                      type="button"
                      onClick={() => setAspectRatio(ratio)}
                      className={cn(
                        'h-9 rounded-md border text-xs font-medium transition-colors',
                        aspectRatio === ratio
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'bg-background hover:bg-accent',
                      )}
                    >
                      {ratio}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="clip-res">Resolution</Label>
                <Select
                  id="clip-res"
                  className="w-full"
                  value={resolution}
                  onChange={(e) => setResolution(e.target.value as ExportResolution)}
                >
                  <option value="1080p">1080p HD</option>
                  <option value="720p">720p</option>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="clip-captions">Burned-in Captions</Label>
                <div className="flex h-9 items-center justify-between rounded-md border px-3">
                  <span className="text-xs text-muted-foreground">
                    {captionsEnabled ? 'Enabled' : 'Disabled'}
                  </span>
                  <Switch
                    id="clip-captions"
                    checked={captionsEnabled}
                    onCheckedChange={setCaptionsEnabled}
                  />
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label>Subtitles ({subtitles.length} cues, relative seconds)</Label>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={saving || rendering}
                    onClick={() => void handleSave(false, true)}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Sync from transcript
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={addCue}>
                    <Plus className="h-3.5 w-3.5" />
                    Add cue
                  </Button>
                </div>
              </div>

              <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-md border p-2">
                {subtitles.length === 0 ? (
                  <p className="py-4 text-center text-xs text-muted-foreground">
                    No subtitle cues for this window. Add a cue or sync from transcript.
                  </p>
                ) : (
                  subtitles.map((cue, idx) => (
                    <div key={cue.id} className="grid grid-cols-[68px_68px_1fr_32px] items-center gap-1.5">
                      <Input
                        type="number"
                        step="0.1"
                        min={0}
                        value={Number(cue.start.toFixed(1))}
                        onChange={(e) => updateCue(idx, { start: Number(e.target.value) })}
                        className="h-8 px-2 font-mono text-xs tabular-nums"
                        aria-label={`Subtitle ${idx + 1} start`}
                      />
                      <Input
                        type="number"
                        step="0.1"
                        min={0}
                        value={Number(cue.end.toFixed(1))}
                        onChange={(e) => updateCue(idx, { end: Number(e.target.value) })}
                        className="h-8 px-2 font-mono text-xs tabular-nums"
                        aria-label={`Subtitle ${idx + 1} end`}
                      />
                      <Input
                        value={cue.text}
                        onChange={(e) => updateCue(idx, { text: e.target.value })}
                        className="h-8 text-xs"
                        aria-label={`Subtitle ${idx + 1} text`}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        onClick={() => removeCue(idx)}
                        aria-label={`Remove subtitle ${idx + 1}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t pt-3">
              <Button
                type="button"
                variant="outline"
                disabled={saving || rendering}
                onClick={() => void handleSave(false, false)}
              >
                {saving ? 'Saving...' : 'Save Changes'}
              </Button>
              <Button
                type="button"
                disabled={saving || rendering}
                onClick={() => void handleSave(true, false)}
              >
                {rendering ? 'Queueing Render...' : 'Save & Generate Clip'}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
