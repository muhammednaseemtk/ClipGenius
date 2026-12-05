import Busboy from 'busboy';
import { Router, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { getEnv, getMissingConfiguration } from '../config/env.js';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { checkRedisConnectivity, getAnalysisQueue } from '../queues/index.js';
import { checkFfmpegCapabilities } from '../services/ffmpeg.js';
import {
  createSignedReadUrl,
  getOwnedProject,
  getProjectTranscript,
  getSupabaseAdmin,
  removeStorageObjects,
  uploadFileToStorage,
} from '../services/supabase.js';
import { UrlImportError, validatePublicVideoUrl } from '../services/urlImport.js';
import type { ClipRecord, ProjectRecord } from '../types/domain.js';

const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']);

const uploadInitSchema = z.object({
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(120).optional(),
  sizeBytes: z.number().int().positive(),
  title: z.string().min(1).max(200).optional(),
});

const fromUrlSchema = z.object({
  url: z.string().url().max(2048),
  title: z.string().min(1).max(200).optional(),
});

function sanitizeTitle(raw: string | undefined, fallback: string): string {
  const cleaned = (raw || '').trim().slice(0, 200);
  return cleaned.length > 0 ? cleaned : fallback;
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

  const redis = await checkRedisConnectivity();
  if (!redis.ok) {
    return {
      ok: false,
      status: 503,
      code: 'REDIS_UNAVAILABLE',
      message: `Background queue requires Redis (${redis.error || 'unavailable'}).`,
      missing: cfg.missingRedis,
    };
  }

  const ff = await checkFfmpegCapabilities();
  if (!ff.ffmpegAvailable || !ff.ffprobeAvailable) {
    return {
      ok: false,
      status: 503,
      code: 'FFMPEG_UNAVAILABLE',
      message: 'FFmpeg or FFprobe binary is not available on the server.',
    };
  }

  return { ok: true };
}

export const projectsRouter = Router();

projectsRouter.get('/', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const sb = getSupabaseAdmin();
    const env = getEnv();
    const { data: projects, error } = await sb
      .from('projects')
      .select('*')
      .eq('user_id', req.user!.id)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) throw new Error(error.message);
    const list = (projects || []) as ProjectRecord[];

    const projectIds = list.map((p) => p.id);
    const clipCountMap = new Map<string, { total: number; ready: number }>();

    if (projectIds.length > 0) {
      const { data: clipRows } = await sb
        .from('clips')
        .select('project_id, status')
        .eq('user_id', req.user!.id)
        .in('project_id', projectIds);

      for (const row of (clipRows || []) as Array<{ project_id: string; status: string }>) {
        const current = clipCountMap.get(row.project_id) || { total: 0, ready: 0 };
        current.total += 1;
        if (row.status === 'ready') current.ready += 1;
        clipCountMap.set(row.project_id, current);
      }
    }

    const enriched = await Promise.all(
      list.map(async (project) => {
        let thumbnailUrl: string | null = null;
        if (project.thumbnail_path) {
          thumbnailUrl = await createSignedReadUrl(env.bucketThumbnails, project.thumbnail_path).catch(() => null);
        }
        const counts = clipCountMap.get(project.id) || { total: 0, ready: 0 };
        return {
          ...project,
          thumbnail_url: thumbnailUrl,
          clip_count: counts.total,
          ready_clip_count: counts.ready,
        };
      }),
    );

    res.json({ projects: enriched });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'PROJECTS_LIST_FAILED',
        message: err instanceof Error ? err.message : 'Failed to load projects.',
      },
    });
  }
});

projectsRouter.post('/upload-init', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = uploadInitSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid upload initialization payload.',
        details: parsed.error.flatten(),
      },
    });
    return;
  }

  const env = getEnv();
  const { filename, contentType, sizeBytes, title } = parsed.data;
  const ext = path.extname(filename).toLowerCase();

  if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
    res.status(400).json({
      error: {
        code: 'UNSUPPORTED_FILE_TYPE',
        message: `Unsupported video file extension "${ext || 'none'}". Supported formats: .mp4, .mov, .webm, .mkv, .m4v.`,
      },
    });
    return;
  }

  if (sizeBytes > env.maxUploadBytes) {
    res.status(413).json({
      error: {
        code: 'FILE_TOO_LARGE',
        message: `File exceeds the maximum allowed size of ${Math.round(env.maxUploadBytes / 1024 / 1024)} MB.`,
      },
    });
    return;
  }

  try {
    const sb = getSupabaseAdmin();
    const projectTitle = sanitizeTitle(title, path.basename(filename, ext) || 'Untitled Video');

    const { data: created, error: insertError } = await sb
      .from('projects')
      .insert({
        user_id: req.user!.id,
        title: projectTitle,
        source_type: 'upload',
        original_filename: filename,
        mime_type: contentType || 'video/mp4',
        file_size_bytes: sizeBytes,
        status: 'pending_upload',
        progress: 0,
        status_message: 'Waiting for upload',
      })
      .select('*')
      .single();

    if (insertError || !created) {
      throw new Error(insertError?.message || 'Failed to create project record.');
    }

    const project = created as ProjectRecord;
    const storagePath = `${req.user!.id}/${project.id}/source${ext}`;

    const { error: updateErr } = await sb
      .from('projects')
      .update({ storage_path: storagePath })
      .eq('id', project.id)
      .eq('user_id', req.user!.id);

    if (updateErr) throw new Error(updateErr.message);

    const { data: signedData, error: signErr } = await sb.storage
      .from(env.bucketVideos)
      .createSignedUploadUrl(storagePath);

    if (signErr || !signedData) {
      await sb.from('projects').delete().eq('id', project.id);
      throw new Error(signErr?.message || 'Failed to create signed storage upload URL.');
    }

    res.status(201).json({
      project: { ...project, storage_path: storagePath },
      upload: {
        signedUrl: signedData.signedUrl,
        token: signedData.token,
        path: signedData.path,
      },
    });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'UPLOAD_INIT_FAILED',
        message: err instanceof Error ? err.message : 'Failed to initialize upload.',
      },
    });
  }
});

projectsRouter.post('/:id/upload-stream', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const projectId = String(req.params.id);
  const env = getEnv();

  let project: ProjectRecord | null = null;
  try {
    project = await getOwnedProject(projectId, req.user!.id);
  } catch (err) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: (err as Error).message } });
    return;
  }

  if (!project) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Project not found.' } });
    return;
  }

  const workDir = path.join(env.tempDir, `upload-${project.id}-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  let tempFilePath: string | null = null;
  let uploadedMime = 'video/mp4';
  let uploadedName = 'source.mp4';
  let receivedBytes = 0;
  let limitExceeded = false;

  const cleanup = () => {
    fs.rmSync(workDir, { recursive: true, force: true });
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const busboy = Busboy({
        headers: req.headers,
        limits: {
          files: 1,
          fileSize: env.maxUploadBytes,
        },
      });

      let sawFile = false;

      busboy.on('file', (_fieldname, fileStream, info) => {
        sawFile = true;
        uploadedName = info.filename || 'source.mp4';
        uploadedMime = info.mimeType || 'video/mp4';
        const ext = path.extname(uploadedName).toLowerCase() || '.mp4';

        if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
          fileStream.resume();
          reject(new Error(`Unsupported file extension "${ext}".`));
          return;
        }

        tempFilePath = path.join(workDir, `source${ext}`);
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

        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
        fileStream.pipe(writeStream);
      });

      busboy.on('finish', () => {
        if (!sawFile) {
          reject(new Error('No video file was provided in the multipart payload.'));
        }
      });

      busboy.on('error', reject);
      req.pipe(busboy);
    });

    if (limitExceeded || !tempFilePath || !fs.existsSync(tempFilePath)) {
      res.status(413).json({
        error: {
          code: 'FILE_TOO_LARGE',
          message: `Uploaded file exceeds maximum allowed size (${Math.round(env.maxUploadBytes / 1024 / 1024)} MB).`,
        },
      });
      return;
    }

    const ext = path.extname(tempFilePath).toLowerCase();
    const storagePath = project.storage_path || `${req.user!.id}/${project.id}/source${ext}`;
    await uploadFileToStorage(env.bucketVideos, storagePath, tempFilePath, uploadedMime);

    const sb = getSupabaseAdmin();
    const { data: updated, error } = await sb
      .from('projects')
      .update({
        storage_path: storagePath,
        original_filename: uploadedName,
        mime_type: uploadedMime,
        file_size_bytes: receivedBytes,
        status_message: 'Uploaded. Ready to analyze.',
      })
      .eq('id', project.id)
      .eq('user_id', req.user!.id)
      .select('*')
      .single();

    if (error) throw new Error(error.message);
    res.json({ project: updated });
  } catch (err) {
    res.status(400).json({
      error: {
        code: 'UPLOAD_FAILED',
        message: err instanceof Error ? err.message : 'Streaming upload failed.',
      },
    });
  } finally {
    cleanup();
  }
});

projectsRouter.post('/from-url', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = fromUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Please provide a valid http:// or https:// video URL.',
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

  try {
    const sb = getSupabaseAdmin();
    const fallbackName = path.basename(validatedUrl.pathname) || validatedUrl.hostname;
    const projectTitle = sanitizeTitle(parsed.data.title, fallbackName);

    const { data: created, error: insertError } = await sb
      .from('projects')
      .insert({
        user_id: req.user!.id,
        title: projectTitle,
        source_type: 'url',
        source_url: validatedUrl.toString(),
        status: 'queued',
        progress: 0,
        status_message: 'Queued for URL download and analysis',
      })
      .select('*')
      .single();

    if (insertError || !created) {
      throw new Error(insertError?.message || 'Failed to create URL project.');
    }

    const queue = await getAnalysisQueue();
    const job = await queue.add('analyze-video', {
      projectId: (created as ProjectRecord).id,
      userId: req.user!.id,
    });

    const { data: updated } = await sb
      .from('projects')
      .update({ analysis_job_id: job.id || null })
      .eq('id', (created as ProjectRecord).id)
      .select('*')
      .single();

    res.status(201).json({ project: updated || created, jobId: job.id });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'URL_PROJECT_FAILED',
        message: err instanceof Error ? err.message : 'Failed to create URL project.',
      },
    });
  }
});

projectsRouter.post('/:id/analyze', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const projectId = String(req.params.id);

  try {
    const project = await getOwnedProject(projectId, req.user!.id);
    if (!project) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Project not found.' } });
      return;
    }

    const prereq = await ensureProcessingPrerequisites();
    if (!prereq.ok) {
      res.status(prereq.status).json({
        error: { code: prereq.code, message: prereq.message, missing: prereq.missing },
      });
      return;
    }

    const env = getEnv();
    const sb = getSupabaseAdmin();

    if (project.source_type === 'upload') {
      if (!project.storage_path) {
        res.status(400).json({
          error: { code: 'MISSING_VIDEO', message: 'Upload has not been initialized.' },
        });
        return;
      }

      const folder = path.posix.dirname(project.storage_path);
      const fileName = path.posix.basename(project.storage_path);
      const { data: listed, error: listErr } = await sb.storage
        .from(env.bucketVideos)
        .list(folder, { search: fileName });

      if (listErr || !listed || !listed.some((item) => item.name === fileName)) {
        res.status(400).json({
          error: {
            code: 'UPLOAD_INCOMPLETE',
            message: 'Uploaded video file was not found in storage yet. Please upload the video first.',
          },
        });
        return;
      }
    }

    if (['queued', 'downloading', 'probing', 'extracting_audio', 'transcribing', 'analyzing'].includes(project.status)) {
      res.json({ project, alreadyQueued: true });
      return;
    }

    const queue = await getAnalysisQueue();
    const job = await queue.add('analyze-video', {
      projectId: project.id,
      userId: req.user!.id,
    });

    const { data: updated, error: updErr } = await sb
      .from('projects')
      .update({
        status: 'queued',
        progress: 0,
        status_message: 'Queued for video analysis',
        error_message: null,
        analysis_job_id: job.id || null,
      })
      .eq('id', project.id)
      .eq('user_id', req.user!.id)
      .select('*')
      .single();

    if (updErr) throw new Error(updErr.message);

    res.json({ project: updated, jobId: job.id });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'ANALYZE_ENQUEUE_FAILED',
        message: err instanceof Error ? err.message : 'Failed to start analysis.',
      },
    });
  }
});

projectsRouter.get('/:id', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const projectId = String(req.params.id);
  const env = getEnv();

  try {
    const project = await getOwnedProject(projectId, req.user!.id);
    if (!project) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Project not found.' } });
      return;
    }

    const sb = getSupabaseAdmin();
    const [transcript, clipsRes] = await Promise.all([
      getProjectTranscript(project.id, req.user!.id),
      sb
        .from('clips')
        .select('*')
        .eq('project_id', project.id)
        .eq('user_id', req.user!.id)
        .order('score', { ascending: false }),
    ]);

    if (clipsRes.error) throw new Error(clipsRes.error.message);
    const clips = (clipsRes.data || []) as ClipRecord[];

    const sourceVideoUrl = project.storage_path
      ? await createSignedReadUrl(env.bucketVideos, project.storage_path).catch(() => null)
      : null;
    const thumbnailUrl = project.thumbnail_path
      ? await createSignedReadUrl(env.bucketThumbnails, project.thumbnail_path).catch(() => null)
      : null;

    const enrichedClips = await Promise.all(
      clips.map(async (clip) => {
        const [clipThumbUrl, subtitledUrl, cleanUrl, srtUrl] = await Promise.all([
          clip.thumbnail_path
            ? createSignedReadUrl(env.bucketThumbnails, clip.thumbnail_path).catch(() => null)
            : Promise.resolve(null),
          clip.output_path_subtitled
            ? createSignedReadUrl(env.bucketClips, clip.output_path_subtitled).catch(() => null)
            : Promise.resolve(null),
          clip.output_path_clean
            ? createSignedReadUrl(env.bucketClips, clip.output_path_clean).catch(() => null)
            : Promise.resolve(null),
          clip.output_srt_path
            ? createSignedReadUrl(env.bucketClips, clip.output_srt_path).catch(() => null)
            : Promise.resolve(null),
        ]);

        return {
          ...clip,
          thumbnail_url: clipThumbUrl,
          subtitled_video_url: subtitledUrl,
          clean_video_url: cleanUrl,
          srt_url: srtUrl,
        };
      }),
    );

    res.json({
      project: {
        ...project,
        source_video_url: sourceVideoUrl,
        thumbnail_url: thumbnailUrl,
      },
      transcript,
      clips: enrichedClips,
    });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'PROJECT_FETCH_FAILED',
        message: err instanceof Error ? err.message : 'Failed to load project details.',
      },
    });
  }
});

projectsRouter.delete('/:id', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const projectId = String(req.params.id);
  const env = getEnv();

  try {
    const project = await getOwnedProject(projectId, req.user!.id);
    if (!project) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Project not found.' } });
      return;
    }

    const sb = getSupabaseAdmin();
    const { data: clips } = await sb
      .from('clips')
      .select('thumbnail_path, output_path_subtitled, output_path_clean, output_srt_path')
      .eq('project_id', project.id)
      .eq('user_id', req.user!.id);

    const clipRows = (clips || []) as Array<
      Pick<ClipRecord, 'thumbnail_path' | 'output_path_subtitled' | 'output_path_clean' | 'output_srt_path'>
    >;

    await Promise.allSettled([
      removeStorageObjects(env.bucketVideos, [project.storage_path]),
      removeStorageObjects(env.bucketThumbnails, [
        project.thumbnail_path,
        ...clipRows.map((c) => c.thumbnail_path),
      ]),
      removeStorageObjects(
        env.bucketClips,
        clipRows.flatMap((c) => [c.output_path_subtitled, c.output_path_clean, c.output_srt_path]),
      ),
    ]);

    const { error: delError } = await sb
      .from('projects')
      .delete()
      .eq('id', project.id)
      .eq('user_id', req.user!.id);

    if (delError) throw new Error(delError.message);
    res.json({ deleted: true, id: project.id });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'PROJECT_DELETE_FAILED',
        message: err instanceof Error ? err.message : 'Failed to delete project.',
      },
    });
  }
});
