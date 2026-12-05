import archiver from 'archiver';
import { Router, type Response } from 'express';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { getEnv, getMissingConfiguration } from '../config/env.js';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { checkRedisConnectivity, getRenderQueue } from '../queues/index.js';
import { checkFfmpegCapabilities } from '../services/ffmpeg.js';
import { buildClipSubtitlesFromTranscript } from '../services/subtitles.js';
import {
  createSignedReadUrl,
  getOwnedClip,
  getOwnedProject,
  getProjectTranscript,
  getSupabaseAdmin,
} from '../services/supabase.js';
import type { ClipRecord } from '../types/domain.js';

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
});

function sanitizeFilename(name: string): string {
  return name
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'clip';
}

async function ensureRenderPrerequisites(): Promise<
  | { ok: true }
  | { ok: false; status: number; code: string; message: string; missing?: string[] }
> {
  const cfg = getMissingConfiguration();
  const redis = await checkRedisConnectivity();
  if (!redis.ok) {
    return {
      ok: false,
      status: 503,
      code: 'REDIS_UNAVAILABLE',
      message: `Background render queue requires Redis (${redis.error || 'unavailable'}).`,
      missing: cfg.missingRedis,
    };
  }

  const ff = await checkFfmpegCapabilities();
  if (!ff.ffmpegAvailable || !ff.ffprobeAvailable) {
    return {
      ok: false,
      status: 503,
      code: 'FFMPEG_UNAVAILABLE',
      message: 'FFmpeg or FFprobe binary is unavailable.',
    };
  }

  return { ok: true };
}

export const clipsRouter = Router();

clipsRouter.get('/', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const env = getEnv();
  try {
    const sb = getSupabaseAdmin();
    const { data, error } = await sb
      .from('clips')
      .select('*, projects(title)')
      .eq('user_id', req.user!.id)
      .eq('status', 'ready')
      .order('rendered_at', { ascending: false })
      .limit(30);

    if (error) throw new Error(error.message);
    const rows = (data || []) as Array<ClipRecord & { projects?: { title: string } | null }>;

    const enriched = await Promise.all(
      rows.map(async (clip) => {
        const [thumbUrl, subtitledUrl, cleanUrl] = await Promise.all([
          clip.thumbnail_path
            ? createSignedReadUrl(env.bucketThumbnails, clip.thumbnail_path).catch(() => null)
            : Promise.resolve(null),
          clip.output_path_subtitled
            ? createSignedReadUrl(env.bucketClips, clip.output_path_subtitled).catch(() => null)
            : Promise.resolve(null),
          clip.output_path_clean
            ? createSignedReadUrl(env.bucketClips, clip.output_path_clean).catch(() => null)
            : Promise.resolve(null),
        ]);
        return {
          ...clip,
          project_title: clip.projects?.title || null,
          thumbnail_url: thumbUrl,
          subtitled_video_url: subtitledUrl,
          clean_video_url: cleanUrl,
        };
      }),
    );

    res.json({ clips: enriched });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'CLIPS_LIST_FAILED',
        message: err instanceof Error ? err.message : 'Failed to fetch generated clips.',
      },
    });
  }
});

clipsRouter.patch('/:id', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const clipId = String(req.params.id);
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

  try {
    const clip = await getOwnedClip(clipId, req.user!.id);
    if (!clip) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Clip not found.' } });
      return;
    }

    const project = await getOwnedProject(clip.project_id, req.user!.id);
    if (!project) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Parent project not found.' } });
      return;
    }

    const nextStart = parsed.data.start_time ?? clip.start_time;
    const nextEnd = parsed.data.end_time ?? clip.end_time;
    const maxDuration = project.duration_seconds ?? Number.MAX_SAFE_INTEGER;

    if (nextStart < 0 || nextEnd <= nextStart || nextEnd - nextStart < 1) {
      res.status(400).json({
        error: {
          code: 'INVALID_TIMESTAMPS',
          message: 'Clip start and end timestamps must be valid and at least 1 second apart.',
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

    let nextSubtitles = parsed.data.subtitles ?? clip.subtitles;
    if (parsed.data.syncSubtitles) {
      const transcript = await getProjectTranscript(project.id, req.user!.id);
      if (transcript) {
        nextSubtitles = buildClipSubtitlesFromTranscript(transcript.segments, nextStart, nextEnd);
      }
    } else if (parsed.data.subtitles) {
      const clipDuration = nextEnd - nextStart;
      nextSubtitles = parsed.data.subtitles
        .filter((cue) => cue.end > cue.start && cue.start < clipDuration)
        .map((cue) => ({
          ...cue,
          start: Math.max(0, Number(cue.start.toFixed(3))),
          end: Math.min(clipDuration, Number(cue.end.toFixed(3))),
        }));
    }

    const updateFields: Record<string, unknown> = {
      start_time: Number(nextStart.toFixed(3)),
      end_time: Number(nextEnd.toFixed(3)),
      subtitles: nextSubtitles,
    };

    if (parsed.data.title !== undefined) updateFields.title = parsed.data.title.trim();
    if (parsed.data.aspect_ratio !== undefined) updateFields.aspect_ratio = parsed.data.aspect_ratio;
    if (parsed.data.resolution !== undefined) updateFields.resolution = parsed.data.resolution;
    if (parsed.data.captions_enabled !== undefined) {
      updateFields.captions_enabled = parsed.data.captions_enabled;
    }

    const sb = getSupabaseAdmin();
    const { data: updated, error } = await sb
      .from('clips')
      .update(updateFields)
      .eq('id', clip.id)
      .eq('user_id', req.user!.id)
      .select('*')
      .single();

    if (error) throw new Error(error.message);
    res.json({ clip: updated });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'CLIP_UPDATE_FAILED',
        message: err instanceof Error ? err.message : 'Failed to update clip.',
      },
    });
  }
});

clipsRouter.post('/:id/render', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const clipId = String(req.params.id);

  try {
    const clip = await getOwnedClip(clipId, req.user!.id);
    if (!clip) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Clip not found.' } });
      return;
    }

    const prereq = await ensureRenderPrerequisites();
    if (!prereq.ok) {
      res.status(prereq.status).json({
        error: { code: prereq.code, message: prereq.message, missing: prereq.missing },
      });
      return;
    }

    const queue = await getRenderQueue();
    const job = await queue.add('render-clip', {
      clipId: clip.id,
      projectId: clip.project_id,
      userId: req.user!.id,
    });

    const sb = getSupabaseAdmin();
    const { data: updated, error } = await sb
      .from('clips')
      .update({
        status: 'queued',
        render_progress: 0,
        render_error: null,
        render_job_id: job.id || null,
      })
      .eq('id', clip.id)
      .eq('user_id', req.user!.id)
      .select('*')
      .single();

    if (error) throw new Error(error.message);
    res.json({ clip: updated, jobId: job.id });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'RENDER_ENQUEUE_FAILED',
        message: err instanceof Error ? err.message : 'Failed to start clip render.',
      },
    });
  }
});

clipsRouter.post('/render-batch', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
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

  try {
    const prereq = await ensureRenderPrerequisites();
    if (!prereq.ok) {
      res.status(prereq.status).json({
        error: { code: prereq.code, message: prereq.message, missing: prereq.missing },
      });
      return;
    }

    const sb = getSupabaseAdmin();
    const uniqueIds = [...new Set(parsed.data.clipIds)];

    const { data: clips, error } = await sb
      .from('clips')
      .select('*')
      .eq('user_id', req.user!.id)
      .in('id', uniqueIds);

    if (error) throw new Error(error.message);
    const ownedClips = (clips || []) as ClipRecord[];
    if (ownedClips.length !== uniqueIds.length) {
      res.status(404).json({
        error: {
          code: 'CLIPS_NOT_FOUND',
          message: 'One or more selected clips do not exist or do not belong to your account.',
        },
      });
      return;
    }

    const queue = await getRenderQueue();
    const results: ClipRecord[] = [];

    for (const clip of ownedClips) {
      const patch: Record<string, unknown> = {
        status: 'queued',
        render_progress: 0,
        render_error: null,
      };
      if (parsed.data.aspect_ratio) patch.aspect_ratio = parsed.data.aspect_ratio;
      if (parsed.data.resolution) patch.resolution = parsed.data.resolution;
      if (parsed.data.captions_enabled !== undefined) {
        patch.captions_enabled = parsed.data.captions_enabled;
      }

      const job = await queue.add('render-clip', {
        clipId: clip.id,
        projectId: clip.project_id,
        userId: req.user!.id,
      });
      patch.render_job_id = job.id || null;

      const { data: updated, error: updErr } = await sb
        .from('clips')
        .update(patch)
        .eq('id', clip.id)
        .eq('user_id', req.user!.id)
        .select('*')
        .single();

      if (updErr) throw new Error(updErr.message);
      results.push(updated as ClipRecord);
    }

    res.json({ clips: results });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'BATCH_RENDER_FAILED',
        message: err instanceof Error ? err.message : 'Failed to queue batch renders.',
      },
    });
  }
});

clipsRouter.get('/:id/download', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const clipId = String(req.params.id);
  const variantRaw = String(req.query.variant || 'subtitled');
  const mode = String(req.query.mode || 'stream');
  const variant = variantRaw === 'clean' || variantRaw === 'srt' ? variantRaw : 'subtitled';
  const env = getEnv();

  try {
    const clip = await getOwnedClip(clipId, req.user!.id);
    if (!clip) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Clip not found.' } });
      return;
    }

    let storagePath: string | null = null;
    let ext = '.mp4';
    let contentType = 'video/mp4';

    if (variant === 'subtitled') {
      storagePath = clip.output_path_subtitled;
    } else if (variant === 'clean') {
      storagePath = clip.output_path_clean;
    } else {
      storagePath = clip.output_srt_path;
      ext = '.srt';
      contentType = 'application/x-subrip; charset=utf-8';
    }

    if (!storagePath) {
      res.status(409).json({
        error: {
          code: 'VARIANT_NOT_RENDERED',
          message:
            variant === 'subtitled'
              ? 'Subtitled MP4 is not available for this clip (render the clip with subtitles or choose clean export).'
              : variant === 'clean'
                ? 'Clip has not been rendered yet. Click Generate Clip first.'
                : 'Subtitle SRT file is not available for this clip.',
        },
      });
      return;
    }

    const baseName = sanitizeFilename(clip.title);
    const suffix = variant === 'srt' ? '' : variant === 'subtitled' ? '-subtitled' : '-clean';
    const downloadFilename = `${baseName}-${clip.aspect_ratio.replace(':', 'x')}-${clip.resolution}${suffix}${ext}`;

    const signedUrl = await createSignedReadUrl(env.bucketClips, storagePath, 3600, downloadFilename);

    if (mode === 'json') {
      res.json({
        url: signedUrl,
        filename: downloadFilename,
        contentType,
        sizeBytes: clip.output_size_bytes,
      });
      return;
    }

    const upstream = await fetch(signedUrl);
    if (!upstream.ok || !upstream.body) {
      throw new Error(`Storage download failed (HTTP ${upstream.status}).`);
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${downloadFilename}"`);
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) {
      res.setHeader('Content-Length', contentLength);
    }

    Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream).pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({
        error: {
          code: 'DOWNLOAD_FAILED',
          message: err instanceof Error ? err.message : 'Failed to download clip.',
        },
      });
    }
  }
});

clipsRouter.post('/download-bundle', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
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

  const env = getEnv();
  const { clipIds, variant } = parsed.data;
  const uniqueIds = [...new Set(clipIds)];

  try {
    const sb = getSupabaseAdmin();
    const { data, error } = await sb
      .from('clips')
      .select('*')
      .eq('user_id', req.user!.id)
      .in('id', uniqueIds);

    if (error) throw new Error(error.message);
    const ownedClips = (data || []) as ClipRecord[];
    if (ownedClips.length !== uniqueIds.length) {
      res.status(404).json({
        error: {
          code: 'CLIPS_NOT_FOUND',
          message: 'One or more selected clips were not found.',
        },
      });
      return;
    }

    const items: Array<{ clip: ClipRecord; storagePath: string; filename: string }> = [];
    const usedNames = new Set<string>();

    for (const clip of ownedClips) {
      const storagePath =
        variant === 'subtitled'
          ? clip.output_path_subtitled || clip.output_path_clean
          : clip.output_path_clean;

      if (!storagePath) {
        res.status(409).json({
          error: {
            code: 'CLIP_NOT_RENDERED',
            message: `Clip "${clip.title}" has not been rendered yet.`,
          },
        });
        return;
      }

      const suffix = variant === 'subtitled' && clip.output_path_subtitled ? '-subtitled' : '-clean';
      let candidate = `${sanitizeFilename(clip.title)}-${clip.aspect_ratio.replace(':', 'x')}-${clip.resolution}${suffix}.mp4`;
      let counter = 2;
      while (usedNames.has(candidate)) {
        candidate = `${sanitizeFilename(clip.title)}-${counter++}${suffix}.mp4`;
      }
      usedNames.add(candidate);
      items.push({ clip, storagePath, filename: candidate });
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="clips-${variant}.zip"`);

    const archive = archiver('zip', { zlib: { level: 0 } });
    archive.on('error', (err) => {
      if (!res.headersSent) {
        res.status(500).json({ error: { code: 'ZIP_ERROR', message: err.message } });
      } else {
        res.destroy(err);
      }
    });
    archive.pipe(res);

    for (const item of items) {
      const signedUrl = await createSignedReadUrl(env.bucketClips, item.storagePath, 1800);
      const upstream = await fetch(signedUrl);
      if (!upstream.ok || !upstream.body) {
        throw new Error(`Failed to fetch rendered file for "${item.clip.title}".`);
      }
      const stream = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream);
      archive.append(stream, { name: item.filename });
    }

    await archive.finalize();
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({
        error: {
          code: 'BUNDLE_DOWNLOAD_FAILED',
          message: err instanceof Error ? err.message : 'Failed to create ZIP archive.',
        },
      });
    }
  }
});
