import archiver from 'archiver';
import Busboy from 'busboy';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { getEnv, getMissingConfiguration } from '../config/env.js';
import { checkFfmpegCapabilities } from '../services/ffmpeg.js';
import { enqueueAnalysis, enqueueClipRender } from '../services/processor.js';
import { buildClipSubtitlesFromTranscript } from '../services/subtitles.js';
import { UrlImportError, validatePublicVideoUrl } from '../services/urlImport.js';
import { workspaceStore } from '../services/workspaceStore.js';
import type { AspectRatio, ExportResolution, VideoJobRecord } from '../types/domain.js';

const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']);

const fromUrlSchema = z.object({
  url: z.string().url().max(2048),
  title: z.string().min(1).max(200).optional(),
  default_aspect_ratio: z.enum(['9:16', '16:9', '1:1']).optional(),
  default_resolution: z.enum(['1080p', '720p']).optional(),
  default_captions_enabled: z.boolean().optional(),
});

const subtitleCueSchema = z.object({
  id: z.string().min(1),
  start: z.number().nonnegative(),
  end: z.number().positive(),
  text: z.string().max(400),
});

const patchClipSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  start_time: z.number().nonnegative().optional(),
  end_time: z.number().positive().optional(),
  aspect_ratio: z.enum(['9:16', '16:9', '1:1']).optional(),
  resolution: z.enum(['1080p', '720p']).optional(),
  captions_enabled: z.boolean().optional(),
  subtitles: z.array(subtitleCueSchema).optional(),
  syncSubtitles: z.boolean().optional(),
});

const batchRenderSchema = z.object({
  clipIds: z.array(z.string().uuid()).min(1).max(50),
  aspect_ratio: z.enum(['9:16', '16:9', '1:1']).optional(),
  resolution: z.enum(['1080p', '720p']).optional(),
  captions_enabled: z.boolean().optional(),
});

const downloadBundleSchema = z.object({
  clipIds: z.array(z.string().uuid()).min(1).max(25),
  variant: z.enum(['subtitled', 'clean']).default('subtitled'),
  cleanup: z.boolean().optional(),
});

interface JobRequest extends Request {
  jobRecord?: VideoJobRecord;
}

function sanitizeTitle(raw: string | undefined, fallback: string): string {
  const cleaned = (raw || '').trim().slice(0, 200);
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeFilename(name: string): string {
  return (
    name
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80) || 'clip'
  );
}

function extractToken(req: Request): string | undefined {
  const headerToken = req.headers['x-job-token'];
  if (typeof headerToken === 'string' && headerToken.trim().length > 0) {
    return headerToken.trim();
  }
  const queryToken = req.query.token;
  if (typeof queryToken === 'string' && queryToken.trim().length > 0) {
    return queryToken.trim();
  }
  return undefined;
}

function requireJobAccess(req: JobRequest, res: Response, next: NextFunction): void {
  const jobId = String(req.params.id || '');
  const token = extractToken(req);
  const job = workspaceStore.verifyAccess(jobId, token);
  if (!job) {
    res.status(404).json({
      error: {
        code: 'JOB_NOT_FOUND',
        message: 'Video session was not found, expired, or access token is invalid.',
      },
    });
    return;
  }
  req.jobRecord = job;
  next();
}

async function ensureProcessingPrerequisites(): Promise<
  | { ok: true }
  | { ok: false; status: number; code: string; message: string; missing?: string[] }
> {
  const cfg = getMissingConfiguration();
  if (!cfg.aiConfigured) {
    return {
      ok: false,
      status: 503,
      code: 'MISSING_AI_CONFIG',
      message: `AI analysis requires ${cfg.missingAi.join(', ')} to be configured for provider "${cfg.aiProvider}".`,
      missing: cfg.missingAi,
    };
  }

  const ff = await checkFfmpegCapabilities();
  if (!ff.ffmpegAvailable || !ff.ffprobeAvailable) {
    return {
      ok: false,
      status: 503,
      code: 'FFMPEG_UNAVAILABLE',
      message: 'FFmpeg or FFprobe binary is unavailable on the server.',
    };
  }

  return { ok: true };
}

function serializeJob(job: VideoJobRecord) {
  const tokenQ = `token=${encodeURIComponent(job.access_token)}`;

  return {
    id: job.id,
    title: job.title,
    source_type: job.source_type,
    source_url: job.source_url,
    original_filename: job.original_filename,
    mime_type: job.mime_type,
    file_size_bytes: job.file_size_bytes,
    duration_seconds: job.duration_seconds,
    width: job.width,
    height: job.height,
    fps: job.fps,
    has_audio: job.has_audio,
    status: job.status,
    progress: job.progress,
    status_message: job.status_message,
    error_message: job.error_message,
    default_aspect_ratio: job.default_aspect_ratio,
    default_resolution: job.default_resolution,
    default_captions_enabled: job.default_captions_enabled,
    source_video_url: job.source_filename ? `/api/jobs/${job.id}/media/source?${tokenQ}` : null,
    thumbnail_url: job.thumbnail_filename
      ? `/api/jobs/${job.id}/media/thumb/${encodeURIComponent(job.thumbnail_filename)}?${tokenQ}`
      : null,
    transcript: job.transcript,
    clips: job.clips.map((clip) => ({
      ...clip,
      thumbnail_url: clip.thumbnail_filename
        ? `/api/jobs/${job.id}/media/thumb/${encodeURIComponent(clip.thumbnail_filename)}?${tokenQ}`
        : null,
      subtitled_video_url: clip.output_subtitled_filename
        ? `/api/jobs/${job.id}/clips/${clip.id}/stream?variant=subtitled&${tokenQ}`
        : null,
      clean_video_url: clip.output_clean_filename
        ? `/api/jobs/${job.id}/clips/${clip.id}/stream?variant=clean&${tokenQ}`
        : null,
      srt_url: clip.output_srt_filename
        ? `/api/jobs/${job.id}/clips/${clip.id}/download?variant=srt&${tokenQ}`
        : null,
    })),
    created_at: job.created_at,
    updated_at: job.updated_at,
    expires_at: job.expires_at,
  };
}

export const jobsRouter = Router();

/**
 * Multipart streaming upload -> stores video in temp workspace and immediately enqueues AI analysis.
 */
jobsRouter.post('/upload', async (req: Request, res: Response) => {
  const prereq = await ensureProcessingPrerequisites();
  if (!prereq.ok) {
    const contentLen = Number(req.headers['content-length'] || 0);
    if (!Number.isFinite(contentLen) || contentLen <= 10 * 1024 * 1024) {
      await new Promise<void>((resolve) => {
        req.resume();
        req.once('end', resolve);
        req.once('error', resolve);
      });
    } else {
      res.setHeader('Connection', 'close');
    }
    res.status(prereq.status).json({
      error: { code: prereq.code, message: prereq.message, missing: prereq.missing },
    });
    return;
  }

  const env = getEnv();
  workspaceStore.init();
  const jobId = crypto.randomUUID();
  const tempJobDir = workspaceStore.getJobDir(jobId);
  fs.mkdirSync(tempJobDir, { recursive: true });

  const releaseLease = workspaceStore.acquireLease(jobId);
  let tempFilePath: string | null = null;
  let uploadedMime = 'video/mp4';
  let uploadedName = 'video.mp4';
  let receivedBytes = 0;
  let limitExceeded = false;
  let aborted = false;

  const fields: Record<string, string> = {};

  const cleanupDir = () => {
    fs.rmSync(tempJobDir, { recursive: true, force: true });
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const busboy = Busboy({
        headers: req.headers,
        limits: {
          files: 1,
          fields: 10,
          fileSize: env.maxUploadBytes,
        },
      });

      let sawFile = false;
      let fileWritePromise: Promise<void> = Promise.resolve();

      req.on('aborted', () => {
        aborted = true;
        reject(new Error('Upload was aborted by client.'));
      });

      busboy.on('field', (name, val) => {
        fields[name] = val;
      });

      busboy.on('file', (_fieldname, fileStream, info) => {
        sawFile = true;
        uploadedName = info.filename || 'video.mp4';
        uploadedMime = info.mimeType || 'video/mp4';
        const ext = path.extname(uploadedName).toLowerCase() || '.mp4';

        if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
          fileStream.resume();
          reject(
            new Error(
              `Unsupported video extension "${ext}". Supported formats: .mp4, .mov, .webm, .mkv, .m4v.`,
            ),
          );
          return;
        }

        tempFilePath = path.join(tempJobDir, `source${ext}`);
        const writeStream = fs.createWriteStream(tempFilePath);

        fileStream.on('data', (chunk: Buffer) => {
          receivedBytes += chunk.length;
        });

        fileStream.on('limit', () => {
          limitExceeded = true;
          fileStream.unpipe(writeStream);
          writeStream.destroy();
          fileStream.resume();
        });

        fileWritePromise = new Promise<void>((resWrite, rejWrite) => {
          writeStream.on('finish', resWrite);
          writeStream.on('close', () => {
            if (limitExceeded) resWrite();
          });
          writeStream.on('error', rejWrite);
        });

        fileStream.pipe(writeStream);
      });

      busboy.on('finish', () => {
        if (!sawFile) {
          reject(new Error('No video file was included in the upload.'));
          return;
        }
        fileWritePromise.then(resolve, reject);
      });

      busboy.on('error', reject);
      req.pipe(busboy);
    });

    if (aborted) {
      cleanupDir();
      return;
    }

    if (limitExceeded || !tempFilePath || !fs.existsSync(tempFilePath) || receivedBytes === 0) {
      cleanupDir();
      res.status(limitExceeded ? 413 : 400).json({
        error: {
          code: limitExceeded ? 'FILE_TOO_LARGE' : 'UPLOAD_FAILED',
          message: limitExceeded
            ? `Uploaded video exceeds maximum allowed size (${Math.round(env.maxUploadBytes / 1024 / 1024)} MB).`
            : 'Upload produced an empty file.',
        },
      });
      return;
    }

    const ext = path.extname(tempFilePath).toLowerCase();
    const defaultAspect = (['9:16', '16:9', '1:1'].includes(fields.default_aspect_ratio || '')
      ? fields.default_aspect_ratio
      : '9:16') as AspectRatio;
    const defaultResolution = (['1080p', '720p'].includes(fields.default_resolution || '')
      ? fields.default_resolution
      : '1080p') as ExportResolution;
    const defaultCaptions = fields.default_captions_enabled !== 'false';

    const job = workspaceStore.createJob({
      id: jobId,
      title: sanitizeTitle(fields.title, path.basename(uploadedName, ext) || 'Uploaded Video'),
      source_type: 'upload',
      source_filename: path.basename(tempFilePath),
      original_filename: uploadedName,
      mime_type: uploadedMime,
      file_size_bytes: receivedBytes,
      default_aspect_ratio: defaultAspect,
      default_resolution: defaultResolution,
      default_captions_enabled: defaultCaptions,
    });

    enqueueAnalysis(job.id);

    res.status(201).json({
      job: serializeJob(job),
      accessToken: job.access_token,
    });
  } catch (err) {
    console.error('[upload] failed', err);
    cleanupDir();
    if (!res.headersSent) {
      res.status(400).json({
        error: {
          code: 'UPLOAD_FAILED',
          message: err instanceof Error ? err.message : 'Video upload failed.',
        },
      });
    }
  } finally {
    releaseLease();
  }
});

jobsRouter.post('/from-url', async (req: Request, res: Response) => {
  const parsed = fromUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Please enter a valid http:// or https:// video URL.',
        details: parsed.error.flatten(),
      },
    });
    return;
  }

  let validatedUrl: URL;
  try {
    validatedUrl = await validatePublicVideoUrl(parsed.data.url);
  } catch (err) {
    if (err instanceof UrlImportError) {
      res.status(400).json({ error: { code: err.code, message: err.message } });
      return;
    }
    res.status(400).json({ error: { code: 'INVALID_URL', message: 'Invalid video URL.' } });
    return;
  }

  const prereq = await ensureProcessingPrerequisites();
  if (!prereq.ok) {
    res.status(prereq.status).json({
      error: { code: prereq.code, message: prereq.message, missing: prereq.missing },
    });
    return;
  }

  const fallbackName = path.basename(validatedUrl.pathname) || validatedUrl.hostname;
  const job = workspaceStore.createJob({
    title: sanitizeTitle(parsed.data.title, fallbackName),
    source_type: 'url',
    source_url: validatedUrl.toString(),
    default_aspect_ratio: parsed.data.default_aspect_ratio,
    default_resolution: parsed.data.default_resolution,
    default_captions_enabled: parsed.data.default_captions_enabled,
  });

  enqueueAnalysis(job.id);

  res.status(201).json({
    job: serializeJob(job),
    accessToken: job.access_token,
  });
});

jobsRouter.get('/:id', requireJobAccess, (req: JobRequest, res: Response) => {
  res.json({ job: serializeJob(req.jobRecord!) });
});

jobsRouter.post('/:id/retry', requireJobAccess, async (req: JobRequest, res: Response) => {
  const job = req.jobRecord!;
  const prereq = await ensureProcessingPrerequisites();
  if (!prereq.ok) {
    res.status(prereq.status).json({
      error: { code: prereq.code, message: prereq.message, missing: prereq.missing },
    });
    return;
  }

  if (['queued', 'downloading', 'probing', 'extracting_audio', 'transcribing', 'analyzing'].includes(job.status)) {
    res.json({ job: serializeJob(job), alreadyQueued: true });
    return;
  }

  const updated = workspaceStore.updateJob(job.id, (j) => {
    j.status = 'queued';
    j.progress = 0;
    j.status_message = 'Queued for retry';
    j.error_message = null;
  });

  enqueueAnalysis(job.id);
  res.json({ job: serializeJob(updated || job) });
});

jobsRouter.delete('/:id', requireJobAccess, (req: JobRequest, res: Response) => {
  const result = workspaceStore.requestDelete(req.jobRecord!.id);
  res.json({ deleted: true, deferred: !result.deletedImmediately });
});

jobsRouter.patch('/:id/clips/:clipId', requireJobAccess, (req: JobRequest, res: Response) => {
  const parsed = patchClipSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid clip update payload.',
        details: parsed.error.flatten(),
      },
    });
    return;
  }

  const job = req.jobRecord!;
  const clipId = String(req.params.clipId);
  const existing = job.clips.find((c) => c.id === clipId);
  if (!existing) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Clip not found.' } });
    return;
  }

  const nextStart = parsed.data.start_time ?? existing.start_time;
  const nextEnd = parsed.data.end_time ?? existing.end_time;
  const maxDuration = job.duration_seconds ?? Number.MAX_SAFE_INTEGER;

  if (nextStart < 0 || nextEnd <= nextStart || nextEnd - nextStart < 1) {
    res.status(400).json({
      error: {
        code: 'INVALID_TIMESTAMPS',
        message: 'Start and end timestamps must be valid and at least 1 second apart.',
      },
    });
    return;
  }

  if (nextEnd > maxDuration + 0.05) {
    res.status(400).json({
      error: {
        code: 'TIMESTAMPS_OUT_OF_BOUNDS',
        message: `End time (${nextEnd.toFixed(1)}s) exceeds video duration (${maxDuration.toFixed(1)}s).`,
      },
    });
    return;
  }

  const updatedClip = workspaceStore.updateClip(job.id, clipId, (clip, parentJob) => {
    clip.start_time = Number(nextStart.toFixed(3));
    clip.end_time = Number(nextEnd.toFixed(3));

    if (parsed.data.title !== undefined) clip.title = parsed.data.title.trim();
    if (parsed.data.aspect_ratio !== undefined) clip.aspect_ratio = parsed.data.aspect_ratio;
    if (parsed.data.resolution !== undefined) clip.resolution = parsed.data.resolution;
    if (parsed.data.captions_enabled !== undefined) {
      clip.captions_enabled = parsed.data.captions_enabled;
    }

    if (parsed.data.syncSubtitles && parentJob.transcript) {
      clip.subtitles = buildClipSubtitlesFromTranscript(
        parentJob.transcript.segments,
        clip.start_time,
        clip.end_time,
      );
    } else if (parsed.data.subtitles) {
      const clipDuration = clip.end_time - clip.start_time;
      clip.subtitles = parsed.data.subtitles
        .filter((cue) => cue.end > cue.start && cue.start < clipDuration)
        .map((cue) => ({
          ...cue,
          start: Math.max(0, Number(cue.start.toFixed(3))),
          end: Math.min(clipDuration, Number(cue.end.toFixed(3))),
        }));
    }
  });

  const latestJob = workspaceStore.getJob(job.id) || job;
  const serialized = serializeJob(latestJob).clips.find((c) => c.id === clipId) || updatedClip;
  res.json({ clip: serialized });
});

jobsRouter.post('/:id/clips/:clipId/render', requireJobAccess, async (req: JobRequest, res: Response) => {
  const ff = await checkFfmpegCapabilities();
  if (!ff.ffmpegAvailable || !ff.ffprobeAvailable) {
    res.status(503).json({
      error: { code: 'FFMPEG_UNAVAILABLE', message: 'FFmpeg or FFprobe is unavailable.' },
    });
    return;
  }

  const job = req.jobRecord!;
  const clipId = String(req.params.clipId);
  const clip = workspaceStore.updateClip(job.id, clipId, (c) => {
    c.status = 'queued';
    c.render_progress = 0;
    c.render_error = null;
  });

  if (!clip) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Clip not found.' } });
    return;
  }

  enqueueClipRender(job.id, clipId);
  const latestJob = workspaceStore.getJob(job.id) || job;
  const serialized = serializeJob(latestJob).clips.find((c) => c.id === clipId) || clip;
  res.json({ clip: serialized });
});

jobsRouter.post('/:id/clips/render-batch', requireJobAccess, async (req: JobRequest, res: Response) => {
  const parsed = batchRenderSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid batch render request.',
        details: parsed.error.flatten(),
      },
    });
    return;
  }

  const ff = await checkFfmpegCapabilities();
  if (!ff.ffmpegAvailable || !ff.ffprobeAvailable) {
    res.status(503).json({
      error: { code: 'FFMPEG_UNAVAILABLE', message: 'FFmpeg or FFprobe is unavailable.' },
    });
    return;
  }

  const job = req.jobRecord!;
  const uniqueIds = [...new Set(parsed.data.clipIds)];
  const matched = uniqueIds.filter((cid) => job.clips.some((c) => c.id === cid));
  if (matched.length !== uniqueIds.length) {
    res.status(404).json({
      error: { code: 'CLIPS_NOT_FOUND', message: 'One or more selected clips do not exist.' },
    });
    return;
  }

  for (const cid of uniqueIds) {
    workspaceStore.updateClip(job.id, cid, (c) => {
      if (parsed.data.aspect_ratio) c.aspect_ratio = parsed.data.aspect_ratio;
      if (parsed.data.resolution) c.resolution = parsed.data.resolution;
      if (parsed.data.captions_enabled !== undefined) {
        c.captions_enabled = parsed.data.captions_enabled;
      }
      c.status = 'queued';
      c.render_progress = 0;
      c.render_error = null;
    });
    enqueueClipRender(job.id, cid);
  }

  const latestJob = workspaceStore.getJob(job.id) || job;
  const serializedClips = serializeJob(latestJob).clips.filter((c) => uniqueIds.includes(c.id));
  res.json({ clips: serializedClips });
});

function sendFileWithLease(
  res: Response,
  jobId: string,
  filePath: string,
  options?: {
    downloadFilename?: string;
    contentType?: string;
    markDownloadedOnFinish?: boolean;
    cleanupAfterDownload?: boolean;
  },
) {
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: { code: 'FILE_NOT_FOUND', message: 'Requested file does not exist.' } });
    return;
  }

  const releaseLease = workspaceStore.acquireLease(jobId);
  let finishedCleanly = false;

  res.on('finish', () => {
    finishedCleanly = res.statusCode >= 200 && res.statusCode < 300;
    if (options?.markDownloadedOnFinish && finishedCleanly) {
      workspaceStore.markDownloaded(jobId, Boolean(options.cleanupAfterDownload));
    }
    releaseLease();
  });

  res.on('close', () => {
    releaseLease();
  });

  if (options?.contentType) {
    res.setHeader('Content-Type', options.contentType);
  }
  if (options?.downloadFilename) {
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${options.downloadFilename}"`,
    );
  }

  res.sendFile(filePath, { dotfiles: 'deny' }, (err) => {
    if (err && !res.headersSent) {
      res.status(500).json({ error: { code: 'STREAM_FAILED', message: err.message } });
    }
  });
}

jobsRouter.get('/:id/media/source', requireJobAccess, (req: JobRequest, res: Response) => {
  const job = req.jobRecord!;
  if (!job.source_filename) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Source video unavailable.' } });
    return;
  }
  const filePath = workspaceStore.resolveSafeFile(job.id, job.source_filename);
  sendFileWithLease(res, job.id, filePath);
});

jobsRouter.get('/:id/media/thumb/:filename', requireJobAccess, (req: JobRequest, res: Response) => {
  const job = req.jobRecord!;
  const filename = String(req.params.filename || '');
  const allowedThumb =
    job.thumbnail_filename === filename ||
    job.clips.some((c) => c.thumbnail_filename === filename);

  if (!allowedThumb) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Thumbnail not found.' } });
    return;
  }

  const filePath = workspaceStore.resolveSafeFile(job.id, filename);
  sendFileWithLease(res, job.id, filePath, { contentType: 'image/jpeg' });
});

jobsRouter.get('/:id/clips/:clipId/stream', requireJobAccess, (req: JobRequest, res: Response) => {
  const job = req.jobRecord!;
  const clip = job.clips.find((c) => c.id === String(req.params.clipId));
  if (!clip) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Clip not found.' } });
    return;
  }

  const variant = req.query.variant === 'clean' ? 'clean' : 'subtitled';
  const filename =
    variant === 'subtitled'
      ? clip.output_subtitled_filename || clip.output_clean_filename
      : clip.output_clean_filename;

  if (!filename) {
    res.status(409).json({
      error: { code: 'NOT_RENDERED', message: 'Clip has not been rendered yet.' },
    });
    return;
  }

  const filePath = workspaceStore.resolveSafeFile(job.id, filename);
  sendFileWithLease(res, job.id, filePath, { contentType: 'video/mp4' });
});

jobsRouter.get('/:id/clips/:clipId/download', requireJobAccess, (req: JobRequest, res: Response) => {
  const job = req.jobRecord!;
  const clip = job.clips.find((c) => c.id === String(req.params.clipId));
  if (!clip) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Clip not found.' } });
    return;
  }

  const variantRaw = String(req.query.variant || 'subtitled');
  const variant = variantRaw === 'clean' || variantRaw === 'srt' ? variantRaw : 'subtitled';
  const cleanupAfter = req.query.cleanup === 'true';

  let filename: string | null = null;
  let ext = '.mp4';
  let contentType = 'video/mp4';

  if (variant === 'subtitled') {
    filename = clip.output_subtitled_filename;
  } else if (variant === 'clean') {
    filename = clip.output_clean_filename;
  } else {
    filename = clip.output_srt_filename;
    ext = '.srt';
    contentType = 'application/x-subrip; charset=utf-8';
  }

  if (!filename) {
    res.status(409).json({
      error: {
        code: 'VARIANT_NOT_RENDERED',
        message:
          variant === 'subtitled'
            ? 'Subtitled MP4 is not available for this clip.'
            : variant === 'clean'
              ? 'Clip has not been rendered yet.'
              : 'Subtitle SRT file is not available for this clip.',
      },
    });
    return;
  }

  const baseName = sanitizeFilename(clip.title);
  const suffix = variant === 'srt' ? '' : variant === 'subtitled' ? '-subtitled' : '-clean';
  const downloadFilename = `${baseName}-${clip.aspect_ratio.replace(':', 'x')}-${clip.resolution}${suffix}${ext}`;
  const filePath = workspaceStore.resolveSafeFile(job.id, filename);

  sendFileWithLease(res, job.id, filePath, {
    downloadFilename,
    contentType,
    markDownloadedOnFinish: true,
    cleanupAfterDownload: cleanupAfter,
  });
});

jobsRouter.post('/:id/download-bundle', requireJobAccess, async (req: JobRequest, res: Response) => {
  const parsed = downloadBundleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid bundle download payload.',
        details: parsed.error.flatten(),
      },
    });
    return;
  }

  const job = req.jobRecord!;
  const { clipIds, variant, cleanup } = parsed.data;
  const uniqueIds = [...new Set(clipIds)];

  const items: Array<{ filePath: string; filename: string }> = [];
  const usedNames = new Set<string>();

  for (const cid of uniqueIds) {
    const clip = job.clips.find((c) => c.id === cid);
    if (!clip) {
      res.status(404).json({
        error: { code: 'CLIPS_NOT_FOUND', message: 'One or more selected clips were not found.' },
      });
      return;
    }

    const storedName =
      variant === 'subtitled'
        ? clip.output_subtitled_filename || clip.output_clean_filename
        : clip.output_clean_filename;

    if (!storedName) {
      res.status(409).json({
        error: {
          code: 'CLIP_NOT_RENDERED',
          message: `Clip "${clip.title}" has not been rendered yet.`,
        },
      });
      return;
    }

    const filePath = workspaceStore.resolveSafeFile(job.id, storedName);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({
        error: { code: 'FILE_MISSING', message: `Rendered file for "${clip.title}" was not found.` },
      });
      return;
    }

    const suffix = variant === 'subtitled' && clip.output_subtitled_filename ? '-subtitled' : '-clean';
    let candidate = `${sanitizeFilename(clip.title)}-${clip.aspect_ratio.replace(':', 'x')}-${clip.resolution}${suffix}.mp4`;
    let counter = 2;
    while (usedNames.has(candidate)) {
      candidate = `${sanitizeFilename(clip.title)}-${counter++}${suffix}.mp4`;
    }
    usedNames.add(candidate);
    items.push({ filePath, filename: candidate });
  }

  const releaseLease = workspaceStore.acquireLease(job.id);
  const archive = archiver('zip', { zlib: { level: 0 } });

  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      workspaceStore.markDownloaded(job.id, Boolean(cleanup));
    }
    releaseLease();
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      archive.abort();
    }
    releaseLease();
  });

  archive.on('error', (err) => {
    if (!res.headersSent) {
      res.status(500).json({ error: { code: 'ZIP_ERROR', message: err.message } });
    } else {
      res.destroy(err);
    }
  });

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="clips-${variant}.zip"`);
  archive.pipe(res);

  try {
    for (const item of items) {
      archive.file(item.filePath, { name: item.filename });
    }
    await archive.finalize();
  } catch (err) {
    archive.abort();
    if (!res.headersSent) {
      res.status(500).json({
        error: {
          code: 'BUNDLE_FAILED',
          message: err instanceof Error ? err.message : 'Failed to create ZIP archive.',
        },
      });
    }
  }
});
