import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getEnv } from '../config/env.js';
import {
  AiConfigurationError,
  detectHooksFromTranscript,
  transcribeAudioChunks,
} from './ai.js';
import {
  detectSceneChanges,
  extractThumbnail,
  getTargetDimensions,
  probeVideo,
  renderClip,
} from './ffmpeg.js';
import {
  buildClipSubtitlesFromTranscript,
  generateAss,
  generateSrt,
} from './subtitles.js';
import { BoundedTaskQueue, UnrecoverableTaskError } from './taskQueue.js';
import { UrlImportError, downloadVideoFromUrl } from './urlImport.js';
import { workspaceStore } from './workspaceStore.js';
import type { ClipItemRecord, JobStatus } from '../types/domain.js';

export const analysisQueue = new BoundedTaskQueue(() => getEnv().maxConcurrentAnalyses);
export const renderQueue = new BoundedTaskQueue(() => getEnv().maxConcurrentRenders);

function setJobProgress(
  jobId: string,
  status: JobStatus,
  progress: number,
  statusMessage: string,
) {
  workspaceStore.updateJob(jobId, (job) => {
    job.status = status;
    job.progress = Math.max(0, Math.min(100, Math.round(progress)));
    job.status_message = statusMessage;
  });
}

function removeFileQuietly(filePath: string | null | undefined) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

export function enqueueAnalysis(jobId: string): boolean {
  return analysisQueue.enqueue({
    key: `analysis:${jobId}`,
    maxAttempts: 2,
    run: () => runAnalysisTask(jobId),
    onRetry: (attempt, max, err) => {
      workspaceStore.updateJob(jobId, (job) => {
        job.status = 'queued';
        job.progress = 0;
        job.status_message = `Retrying analysis (${attempt}/${max}): ${err.message}`;
      });
    },
    onFinalFailure: (err) => {
      workspaceStore.updateJob(jobId, (job) => {
        job.status = 'failed';
        job.progress = 0;
        job.status_message = 'Analysis failed';
        job.error_message = err.message;
      });
    },
  });
}

export function enqueueClipRender(jobId: string, clipId: string): boolean {
  return renderQueue.enqueue({
    key: `render:${jobId}:${clipId}`,
    maxAttempts: 2,
    run: () => runRenderTask(jobId, clipId),
    onRetry: (attempt, max, err) => {
      workspaceStore.updateClip(jobId, clipId, (clip) => {
        clip.status = 'queued';
        clip.render_progress = 0;
        clip.render_error = `Retrying (${attempt}/${max}): ${err.message}`;
      });
    },
    onFinalFailure: (err) => {
      workspaceStore.updateClip(jobId, clipId, (clip) => {
        clip.status = 'failed';
        clip.render_progress = 0;
        clip.render_error = err.message;
      });
    },
  });
}

async function runAnalysisTask(jobId: string): Promise<void> {
  const releaseLease = workspaceStore.acquireLease(jobId);
  const env = getEnv();
  const jobDir = workspaceStore.getJobDir(jobId);
  const audioDir = path.join(jobDir, `audio_chunks_${Date.now()}`);

  try {
    const job = workspaceStore.getJob(jobId);
    if (!job) {
      throw new UnrecoverableTaskError('Job workspace no longer exists.');
    }

    let sourcePath: string;
    if (job.source_type === 'url') {
      if (job.source_filename && fs.existsSync(workspaceStore.resolveSafeFile(jobId, job.source_filename))) {
        sourcePath = workspaceStore.resolveSafeFile(jobId, job.source_filename);
      } else {
        if (!job.source_url) {
          throw new UnrecoverableTaskError('Missing video URL.');
        }
        setJobProgress(jobId, 'downloading', 5, 'Downloading video from URL...');
        const downloaded = await downloadVideoFromUrl(job.source_url, jobDir, (bytes, total) => {
          if (total && total > 0) {
            setJobProgress(jobId, 'downloading', 5 + Math.round((bytes / total) * 20), 'Downloading video from URL...');
          }
        });
        sourcePath = downloaded.filePath;
        workspaceStore.updateJob(jobId, (j) => {
          j.source_filename = path.basename(downloaded.filePath);
          j.original_filename = path.basename(downloaded.filePath);
          j.mime_type = downloaded.mimeType;
          j.file_size_bytes = downloaded.sizeBytes;
          if (!j.title || j.title === 'Imported Video') {
            j.title = downloaded.title;
          }
        });
      }
    } else {
      if (!job.source_filename) {
        throw new UnrecoverableTaskError('Uploaded source file is missing.');
      }
      sourcePath = workspaceStore.resolveSafeFile(jobId, job.source_filename);
      if (!fs.existsSync(sourcePath)) {
        throw new UnrecoverableTaskError('Uploaded source file was not found on disk.');
      }
    }

    setJobProgress(jobId, 'probing', 30, 'Inspecting video metadata with FFprobe...');
    const probe = await probeVideo(sourcePath);

    if (probe.durationSeconds > env.maxVideoDurationSeconds && env.maxVideoDurationSeconds > 0) {
      removeFileQuietly(sourcePath);
      workspaceStore.updateJob(jobId, (j) => {
        j.source_filename = null;
      });
      throw new UnrecoverableTaskError(
        `Video duration (${Math.round(probe.durationSeconds)}s) exceeds the maximum allowed limit of ${env.maxVideoDurationSeconds}s.`,
      );
    }

    const projectThumbFilename = 'source-thumb.jpg';
    const projectThumbPath = workspaceStore.resolveSafeFile(jobId, projectThumbFilename);
    await extractThumbnail(
      sourcePath,
      Math.min(2, probe.durationSeconds / 4),
      projectThumbPath,
    );

    workspaceStore.updateJob(jobId, (j) => {
      j.duration_seconds = probe.durationSeconds;
      j.width = probe.width;
      j.height = probe.height;
      j.fps = probe.fps;
      j.has_audio = probe.hasAudio;
      j.file_size_bytes = probe.sizeBytes;
      j.thumbnail_filename = projectThumbFilename;
    });

    setJobProgress(jobId, 'analyzing', 55, 'Detecting scenes with FFmpeg...');
    const boundaries = await detectSceneChanges(sourcePath);
    const segments: { start: number; end: number }[] = [];
    for (let i = 0; i < boundaries.length; i++) {
      const start = boundaries[i]!;
      const end = i + 1 < boundaries.length ? boundaries[i + 1]! : probe.durationSeconds;
      if (end - start >= 8) segments.push({ start, end });
    }
    const durations = [15, 30, 45, 60];
    const detected: { title: string; description: string; hook_explanation: string; category: string; score: number; start_time: number; end_time: number }[] = [];
    for (const seg of segments) {
      for (const d of durations) {
        if (seg.end - seg.start >= d) {
          const end = Math.min(seg.start + d, probe.durationSeconds);
          detected.push({
            title: `Clip ${detected.length + 1}`,
            description: 'Auto-detected scene segment',
            hook_explanation: 'Technical activity segment',
            category: 'scene',
            score: Math.round((seg.end - seg.start) * 10 + d),
            start_time: seg.start,
            end_time: end,
          });
        }
      }
    }
    // dedupe overlaps
    const filtered: typeof detected = [];
    for (const c of detected.sort((a,b)=>b.score-a.score)) {
      if (!filtered.some(f => Math.abs(f.start_time - c.start_time) < 5 && Math.abs(f.end_time - c.end_time) < 5)) {
        filtered.push(c);
      }
      if (filtered.length >= 20) break;
    }

    const currentJob = workspaceStore.getJob(jobId);
    if (!currentJob) {
      throw new UnrecoverableTaskError('Job disappeared during analysis.');
    }

    // Remove previous clip thumbnails/renders if re-analyzing
    for (const oldClip of currentJob.clips) {
      removeFileQuietly(oldClip.thumbnail_filename ? workspaceStore.resolveSafeFile(jobId, oldClip.thumbnail_filename) : null);
      removeFileQuietly(oldClip.output_clean_filename ? workspaceStore.resolveSafeFile(jobId, oldClip.output_clean_filename) : null);
      removeFileQuietly(oldClip.output_subtitled_filename ? workspaceStore.resolveSafeFile(jobId, oldClip.output_subtitled_filename) : null);
      removeFileQuietly(oldClip.output_srt_filename ? workspaceStore.resolveSafeFile(jobId, oldClip.output_srt_filename) : null);
    }

    setJobProgress(jobId, 'analyzing', 90, 'Generating clip thumbnails...');
    const newClips: ClipItemRecord[] = [];

    for (let i = 0; i < detected.length; i++) {
      const item = detected[i]!;
      const clipId = crypto.randomUUID();
      const clipDuration = item.end_time - item.start_time;
      const thumbTs = item.start_time + Math.min(1.5, clipDuration / 3);
      const thumbFilename = `clip_thumb_${clipId}.jpg`;
      const thumbLocal = workspaceStore.resolveSafeFile(jobId, thumbFilename);

      await extractThumbnail(sourcePath, thumbTs, thumbLocal);

      const subtitles: any[] = [];

      newClips.push({
        id: clipId,
        title: item.title,
        description: item.description,
        hook_explanation: item.hook_explanation,
        category: item.category,
        score: item.score,
        start_time: item.start_time,
        end_time: item.end_time,
        aspect_ratio: currentJob.default_aspect_ratio,
        resolution: currentJob.default_resolution,
        captions_enabled: currentJob.default_captions_enabled,
        subtitles,
        thumbnail_filename: thumbFilename,
        status: 'detected',
        render_progress: 0,
        render_error: null,
        output_clean_filename: null,
        output_subtitled_filename: null,
        output_srt_filename: null,
        output_size_bytes: null,
        rendered_at: null,
      });
    }

    workspaceStore.updateJob(jobId, (j) => {
      j.clips = newClips;
      j.status = 'ready';
      j.progress = 100;
      j.status_message = `Detected ${newClips.length} clips`;
      j.error_message = null;
    });
  } catch (err) {
    if (
      err instanceof UrlImportError &&
      ['INVALID_URL', 'BLOCKED_HOST', 'ACCESS_RESTRICTED', 'UNSUPPORTED_SOURCE', 'FILE_TOO_LARGE'].includes(err.code)
    ) {
      throw new UnrecoverableTaskError(err.message);
    }
    if (err instanceof AiConfigurationError) {
      throw new UnrecoverableTaskError(err.message);
    }
    throw err;
  } finally {
    // Always delete temporary extracted audio chunks immediately
    fs.rmSync(audioDir, { recursive: true, force: true });
    releaseLease();
  }
}

async function runRenderTask(jobId: string, clipId: string): Promise<void> {
  const releaseLease = workspaceStore.acquireLease(jobId);
  const workSubDir = path.join(workspaceStore.getJobDir(jobId), `render_tmp_${clipId}_${Date.now()}`);

  try {
    const job = workspaceStore.getJob(jobId);
    const clip = job?.clips.find((c) => c.id === clipId);
    if (!job || !clip) {
      throw new UnrecoverableTaskError('Job or clip no longer exists.');
    }
    if (!job.source_filename) {
      throw new UnrecoverableTaskError('Source video file is unavailable.');
    }
    const sourcePath = workspaceStore.resolveSafeFile(jobId, job.source_filename);
    if (!fs.existsSync(sourcePath)) {
      throw new UnrecoverableTaskError('Source video file is missing from temporary storage.');
    }

    workspaceStore.updateClip(jobId, clipId, (c) => {
      c.status = 'rendering';
      c.render_progress = 2;
      c.render_error = null;
    });

    fs.mkdirSync(workSubDir, { recursive: true });
    const hasCues = Array.isArray(clip.subtitles) && clip.subtitles.length > 0;
    const { width, height } = getTargetDimensions(clip.aspect_ratio, clip.resolution);

    const version = Date.now();
    const cleanFilename = `clip_${clipId}_clean_${version}.mp4`;
    const subtitledFilename = `clip_${clipId}_subtitled_${version}.mp4`;
    const srtFilename = `clip_${clipId}_${version}.srt`;
    const thumbFilename = `clip_${clipId}_thumb_${version}.jpg`;

    const cleanOutputPath = workspaceStore.resolveSafeFile(jobId, cleanFilename);
    const subtitledOutputPath = workspaceStore.resolveSafeFile(jobId, subtitledFilename);
    const srtOutputPath = workspaceStore.resolveSafeFile(jobId, srtFilename);
    const assTempPath = path.join(workSubDir, 'subs.ass');
    const thumbOutputPath = workspaceStore.resolveSafeFile(jobId, thumbFilename);

    if (hasCues) {
      fs.writeFileSync(srtOutputPath, generateSrt(clip.subtitles), 'utf8');
      fs.writeFileSync(assTempPath, generateAss(clip.subtitles, width, height), 'utf8');
    }

    let lastPct = -1;
    await renderClip({
      inputPath: sourcePath,
      outputCleanPath: cleanOutputPath,
      outputSubtitledPath: hasCues ? subtitledOutputPath : undefined,
      subtitleAssPath: hasCues ? assTempPath : undefined,
      startTime: clip.start_time,
      endTime: clip.end_time,
      aspectRatio: clip.aspect_ratio,
      resolution: clip.resolution,
      hasAudio: job.has_audio,
      onProgress: (pct) => {
        const mapped = Math.min(95, Math.max(5, Math.round(pct * 0.95)));
        if (mapped >= lastPct + 5 || mapped === 95) {
          lastPct = mapped;
          workspaceStore.updateClip(jobId, clipId, (c) => {
            c.status = 'rendering';
            c.render_progress = mapped;
          });
        }
      },
    });

    const clipMidpoint = Math.max(0, (clip.end_time - clip.start_time) / 2);
    await extractThumbnail(cleanOutputPath, clipMidpoint, thumbOutputPath);

    const prevClean = clip.output_clean_filename;
    const prevSub = clip.output_subtitled_filename;
    const prevSrt = clip.output_srt_filename;
    const prevThumb = clip.thumbnail_filename;

    const finalSubFilename =
      hasCues && fs.existsSync(subtitledOutputPath) ? subtitledFilename : null;
    const finalSrtFilename = hasCues && fs.existsSync(srtOutputPath) ? srtFilename : null;
    const primaryPath =
      clip.captions_enabled && finalSubFilename ? subtitledOutputPath : cleanOutputPath;
    const sizeBytes = fs.statSync(primaryPath).size;

    workspaceStore.updateClip(jobId, clipId, (c) => {
      c.status = 'ready';
      c.render_progress = 100;
      c.render_error = null;
      c.output_clean_filename = cleanFilename;
      c.output_subtitled_filename = finalSubFilename;
      c.output_srt_filename = finalSrtFilename;
      c.thumbnail_filename = thumbFilename;
      c.output_size_bytes = sizeBytes;
      c.rendered_at = new Date().toISOString();
    });

    // Clean up previous render outputs for this clip
    removeFileQuietly(prevClean && prevClean !== cleanFilename ? workspaceStore.resolveSafeFile(jobId, prevClean) : null);
    removeFileQuietly(prevSub && prevSub !== finalSubFilename ? workspaceStore.resolveSafeFile(jobId, prevSub) : null);
    removeFileQuietly(prevSrt && prevSrt !== finalSrtFilename ? workspaceStore.resolveSafeFile(jobId, prevSrt) : null);
    removeFileQuietly(prevThumb && prevThumb !== thumbFilename ? workspaceStore.resolveSafeFile(jobId, prevThumb) : null);
  } finally {
    fs.rmSync(workSubDir, { recursive: true, force: true });
    releaseLease();
  }
}
