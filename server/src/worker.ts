import { UnrecoverableError, Worker, type Job } from 'bullmq';
import fs from 'node:fs';
import path from 'node:path';
import { getEnv, getMissingConfiguration } from './config/env.js';
import {
  CLIP_RENDER_QUEUE,
  VIDEO_ANALYSIS_QUEUE,
  createRedisConnection,
  type ClipRenderJobData,
  type VideoAnalysisJobData,
} from './queues/index.js';
import {
  AiConfigurationError,
  detectHooksFromTranscript,
  transcribeAudioChunks,
} from './services/ai.js';
import {
  extractAudioChunks,
  extractThumbnail,
  getTargetDimensions,
  probeVideo,
  renderClip,
} from './services/ffmpeg.js';
import {
  buildClipSubtitlesFromTranscript,
  generateAss,
  generateSrt,
} from './services/subtitles.js';
import {
  downloadFileFromStorage,
  getOrCreateUserSettings,
  getOwnedClip,
  getOwnedProject,
  getSupabaseAdmin,
  uploadFileToStorage,
} from './services/supabase.js';
import { UrlImportError, downloadVideoFromUrl } from './services/urlImport.js';
import type { ProjectStatus } from './types/domain.js';

function cleanStaleTempDirs(baseTempDir: string, maxAgeMs = 6 * 60 * 60 * 1000) {
  if (!fs.existsSync(baseTempDir)) return;
  const now = Date.now();
  for (const entry of fs.readdirSync(baseTempDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(baseTempDir, entry.name);
    try {
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs > maxAgeMs) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup race
    }
  }
}

async function updateProjectProgress(
  projectId: string,
  userId: string,
  status: ProjectStatus,
  progress: number,
  statusMessage: string,
  extra: Record<string, unknown> = {},
) {
  const sb = getSupabaseAdmin();
  const { error } = await sb
    .from('projects')
    .update({
      status,
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      status_message: statusMessage,
      ...extra,
    })
    .eq('id', projectId)
    .eq('user_id', userId);
  if (error) {
    console.warn(`[worker] Failed to update project ${projectId}:`, error.message);
  }
}

async function processVideoAnalysis(job: Job<VideoAnalysisJobData>): Promise<void> {
  const { projectId, userId } = job.data;
  const env = getEnv();
  const sb = getSupabaseAdmin();

  const project = await getOwnedProject(projectId, userId);
  if (!project) {
    throw new UnrecoverableError(`Project ${projectId} no longer exists.`);
  }

  const workDir = path.join(env.tempDir, `analysis-${projectId}-${job.id || Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    let localVideoPath: string;
    let storagePath = project.storage_path;

    if (project.source_type === 'url') {
      if (!project.source_url) {
        throw new UnrecoverableError('Project is missing source_url.');
      }

      if (storagePath) {
        await updateProjectProgress(projectId, userId, 'downloading', 10, 'Downloading cached source video...');
        const ext = path.extname(storagePath) || '.mp4';
        localVideoPath = path.join(workDir, `source${ext}`);
        await downloadFileFromStorage(env.bucketVideos, storagePath, localVideoPath);
      } else {
        await updateProjectProgress(projectId, userId, 'downloading', 5, 'Downloading video from URL...');
        const downloaded = await downloadVideoFromUrl(project.source_url, workDir, (bytes, total) => {
          if (total && total > 0) {
            const pct = 5 + Math.round((bytes / total) * 20);
            void job.updateProgress(pct);
          }
        });

        localVideoPath = downloaded.filePath;
        const ext = path.extname(localVideoPath) || '.mp4';
        storagePath = `${userId}/${projectId}/source${ext}`;

        await updateProjectProgress(projectId, userId, 'downloading', 25, 'Storing imported video...');
        await uploadFileToStorage(env.bucketVideos, storagePath, localVideoPath, downloaded.mimeType);

        await sb
          .from('projects')
          .update({
            storage_path: storagePath,
            mime_type: downloaded.mimeType,
            file_size_bytes: downloaded.sizeBytes,
            original_filename: path.basename(localVideoPath),
          })
          .eq('id', projectId)
          .eq('user_id', userId);
      }
    } else {
      if (!storagePath) {
        throw new UnrecoverableError('Project is missing uploaded video storage_path.');
      }
      await updateProjectProgress(projectId, userId, 'downloading', 15, 'Fetching uploaded video for processing...');
      const ext = path.extname(storagePath) || '.mp4';
      localVideoPath = path.join(workDir, `source${ext}`);
      await downloadFileFromStorage(env.bucketVideos, storagePath, localVideoPath);
    }

    await updateProjectProgress(projectId, userId, 'probing', 30, 'Inspecting video metadata with FFprobe...');
    const probe = await probeVideo(localVideoPath);

    if (!probe.hasAudio) {
      throw new UnrecoverableError(
        'This video does not contain an audio track. Speech transcription requires audio.',
      );
    }

    const projectThumbLocal = path.join(workDir, 'project_thumb.jpg');
    await extractThumbnail(
      localVideoPath,
      Math.min(2, probe.durationSeconds / 4),
      projectThumbLocal,
    );
    const projectThumbPath = `${userId}/${projectId}/project-thumb.jpg`;
    await uploadFileToStorage(env.bucketThumbnails, projectThumbPath, projectThumbLocal, 'image/jpeg');

    await sb
      .from('projects')
      .update({
        duration_seconds: probe.durationSeconds,
        width: probe.width,
        height: probe.height,
        fps: probe.fps,
        has_audio: probe.hasAudio,
        file_size_bytes: probe.sizeBytes,
        thumbnail_path: projectThumbPath,
      })
      .eq('id', projectId)
      .eq('user_id', userId);

    await updateProjectProgress(projectId, userId, 'extracting_audio', 40, 'Extracting audio for speech transcription...');
    const audioDir = path.join(workDir, 'audio_chunks');
    const chunks = await extractAudioChunks(localVideoPath, audioDir);

    await updateProjectProgress(projectId, userId, 'transcribing', 55, 'Transcribing complete speech with AI...');
    const transcription = await transcribeAudioChunks(chunks);

    if (!transcription.fullText || transcription.segments.length === 0) {
      throw new UnrecoverableError('No intelligible spoken speech was detected in this video.');
    }

    const { error: transcriptErr } = await sb.from('transcripts').upsert(
      {
        project_id: projectId,
        user_id: userId,
        language: transcription.language,
        provider: transcription.provider,
        full_text: transcription.fullText,
        segments: transcription.segments,
      },
      { onConflict: 'project_id' },
    );
    if (transcriptErr) throw new Error(`Failed to store transcript: ${transcriptErr.message}`);

    await updateProjectProgress(projectId, userId, 'analyzing', 78, 'Detecting strongest hooks and key moments...');
    const detectedClips = await detectHooksFromTranscript(
      transcription.segments,
      probe.durationSeconds,
    );

    const userSettings = await getOrCreateUserSettings(userId);

    // Replace previous detected clips when re-analyzing
    await sb
      .from('clips')
      .delete()
      .eq('project_id', projectId)
      .eq('user_id', userId);

    await updateProjectProgress(projectId, userId, 'analyzing', 90, 'Generating clip thumbnails...');
    const clipInserts: Array<Record<string, unknown>> = [];

    for (let i = 0; i < detectedClips.length; i++) {
      const candidate = detectedClips[i]!;
      const clipDuration = candidate.end_time - candidate.start_time;
      const thumbTs = candidate.start_time + Math.min(1.5, clipDuration / 3);
      const clipThumbLocal = path.join(workDir, `clip_thumb_${i}.jpg`);
      const clipThumbRemote = `${userId}/${projectId}/clip_${i}_${Date.now()}.jpg`;

      await extractThumbnail(localVideoPath, thumbTs, clipThumbLocal);
      await uploadFileToStorage(env.bucketThumbnails, clipThumbRemote, clipThumbLocal, 'image/jpeg');

      const subtitles = buildClipSubtitlesFromTranscript(
        transcription.segments,
        candidate.start_time,
        candidate.end_time,
      );

      clipInserts.push({
        project_id: projectId,
        user_id: userId,
        title: candidate.title,
        description: candidate.description,
        hook_explanation: candidate.hook_explanation,
        category: candidate.category,
        score: candidate.score,
        start_time: candidate.start_time,
        end_time: candidate.end_time,
        aspect_ratio: userSettings.default_aspect_ratio,
        resolution: userSettings.default_resolution,
        captions_enabled: userSettings.default_captions_enabled,
        subtitles,
        thumbnail_path: clipThumbRemote,
        status: 'detected',
        render_progress: 0,
      });
    }

    const { error: clipInsertErr } = await sb.from('clips').insert(clipInserts);
    if (clipInsertErr) throw new Error(`Failed to save detected clips: ${clipInsertErr.message}`);

    await updateProjectProgress(
      projectId,
      userId,
      'ready',
      100,
      `Detected ${clipInserts.length} clips`,
      { error_message: null },
    );
  } catch (err) {
    if (
      err instanceof UrlImportError &&
      ['INVALID_URL', 'BLOCKED_HOST', 'ACCESS_RESTRICTED', 'UNSUPPORTED_SOURCE', 'FILE_TOO_LARGE'].includes(err.code)
    ) {
      throw new UnrecoverableError(err.message);
    }
    if (err instanceof AiConfigurationError) {
      throw new UnrecoverableError(err.message);
    }
    throw err;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function processClipRender(job: Job<ClipRenderJobData>): Promise<void> {
  const { clipId, projectId, userId } = job.data;
  const env = getEnv();
  const sb = getSupabaseAdmin();

  const [clip, project] = await Promise.all([
    getOwnedClip(clipId, userId),
    getOwnedProject(projectId, userId),
  ]);

  if (!clip || !project) {
    throw new UnrecoverableError('Clip or parent project no longer exists.');
  }
  if (!project.storage_path) {
    throw new UnrecoverableError('Source video is missing from storage.');
  }

  const workDir = path.join(env.tempDir, `render-${clipId}-${job.id || Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  const updateClipProgress = async (pct: number) => {
    const safePct = Math.max(0, Math.min(99, Math.round(pct)));
    await sb
      .from('clips')
      .update({ status: 'rendering', render_progress: safePct })
      .eq('id', clipId)
      .eq('user_id', userId);
    void job.updateProgress(safePct);
  };

  try {
    await sb
      .from('clips')
      .update({ status: 'rendering', render_progress: 2, render_error: null })
      .eq('id', clipId)
      .eq('user_id', userId);

    const ext = path.extname(project.storage_path) || '.mp4';
    const localVideoPath = path.join(workDir, `source${ext}`);
    await downloadFileFromStorage(env.bucketVideos, project.storage_path, localVideoPath);

    const hasCues = Array.isArray(clip.subtitles) && clip.subtitles.length > 0;
    const { width, height } = getTargetDimensions(clip.aspect_ratio, clip.resolution);

    const cleanOutputLocal = path.join(workDir, 'clip-clean.mp4');
    const subtitledOutputLocal = path.join(workDir, 'clip-subtitled.mp4');
    const srtLocal = path.join(workDir, 'clip.srt');
    const assLocal = path.join(workDir, 'subs.ass');

    if (hasCues) {
      fs.writeFileSync(srtLocal, generateSrt(clip.subtitles), 'utf8');
      fs.writeFileSync(assLocal, generateAss(clip.subtitles, width, height), 'utf8');
    }

    let lastDbUpdateMs = 0;
    let lastDbPct = -1;

    await renderClip({
      inputPath: localVideoPath,
      outputCleanPath: cleanOutputLocal,
      outputSubtitledPath: hasCues ? subtitledOutputLocal : undefined,
      subtitleAssPath: hasCues ? assLocal : undefined,
      startTime: clip.start_time,
      endTime: clip.end_time,
      aspectRatio: clip.aspect_ratio,
      resolution: clip.resolution,
      hasAudio: project.has_audio,
      onProgress: (pct) => {
        const now = Date.now();
        if (pct >= lastDbPct + 5 || now - lastDbUpdateMs > 1500) {
          lastDbPct = pct;
          lastDbUpdateMs = now;
          void updateClipProgress(Math.min(92, Math.max(5, Math.round(pct * 0.92))));
        }
      },
    });

    // Update thumbnail from rendered clean clip midpoint so thumbnail reflects aspect ratio & trim
    const clipThumbLocal = path.join(workDir, 'thumb.jpg');
    const clipMidpoint = Math.max(0, (clip.end_time - clip.start_time) / 2);
    await extractThumbnail(cleanOutputLocal, clipMidpoint, clipThumbLocal);

    const version = Date.now();
    const cleanRemote = `${userId}/${projectId}/${clipId}/clean_${version}.mp4`;
    const subtitledRemote = hasCues && fs.existsSync(subtitledOutputLocal)
      ? `${userId}/${projectId}/${clipId}/subtitled_${version}.mp4`
      : null;
    const srtRemote = hasCues && fs.existsSync(srtLocal)
      ? `${userId}/${projectId}/${clipId}/subtitles_${version}.srt`
      : null;
    const thumbRemote = `${userId}/${projectId}/${clipId}_thumb_${version}.jpg`;

    await uploadFileToStorage(env.bucketClips, cleanRemote, cleanOutputLocal, 'video/mp4');
    if (subtitledRemote) {
      await uploadFileToStorage(env.bucketClips, subtitledRemote, subtitledOutputLocal, 'video/mp4');
    }
    if (srtRemote) {
      await uploadFileToStorage(env.bucketClips, srtRemote, srtLocal, 'text/plain; charset=utf-8');
    }
    await uploadFileToStorage(env.bucketThumbnails, thumbRemote, clipThumbLocal, 'image/jpeg');

    const primaryLocal =
      clip.captions_enabled && subtitledRemote ? subtitledOutputLocal : cleanOutputLocal;
    const sizeBytes = fs.statSync(primaryLocal).size;

    const { error: finalErr } = await sb
      .from('clips')
      .update({
        status: 'ready',
        render_progress: 100,
        render_error: null,
        output_path_clean: cleanRemote,
        output_path_subtitled: subtitledRemote,
        output_srt_path: srtRemote,
        thumbnail_path: thumbRemote,
        output_size_bytes: sizeBytes,
        rendered_at: new Date().toISOString(),
      })
      .eq('id', clipId)
      .eq('user_id', userId);

    if (finalErr) throw new Error(finalErr.message);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function startWorker() {
  const cfg = getMissingConfiguration();
  if (!cfg.supabaseConfigured || !cfg.redisConfigured) {
    console.error(
      `[worker] Cannot start. Missing configuration: ${[...cfg.missingSupabase, ...cfg.missingRedis].join(', ')}`,
    );
    process.exit(1);
  }

  const env = getEnv();
  fs.mkdirSync(env.tempDir, { recursive: true });
  cleanStaleTempDirs(env.tempDir);

  const analysisConn = createRedisConnection();
  const renderConn = createRedisConnection();
  await Promise.all([analysisConn.connect(), renderConn.connect()]);

  const analysisWorker = new Worker<VideoAnalysisJobData>(
    VIDEO_ANALYSIS_QUEUE,
    processVideoAnalysis,
    { connection: analysisConn, concurrency: 2 },
  );

  const renderWorker = new Worker<ClipRenderJobData>(
    CLIP_RENDER_QUEUE,
    processClipRender,
    { connection: renderConn, concurrency: 2 },
  );

  analysisWorker.on('failed', async (job, err) => {
    if (!job) return;
    const maxAttempts = job.opts.attempts || 1;
    const isFinal = err instanceof UnrecoverableError || job.attemptsMade >= maxAttempts;
    console.error(`[worker:analysis] Job ${job.id} failed (attempt ${job.attemptsMade}/${maxAttempts}):`, err.message);

    if (isFinal) {
      await updateProjectProgress(
        job.data.projectId,
        job.data.userId,
        'failed',
        0,
        'Analysis failed',
        { error_message: err.message },
      );
    } else {
      await updateProjectProgress(
        job.data.projectId,
        job.data.userId,
        'queued',
        0,
        `Retrying analysis (attempt ${job.attemptsMade + 1}/${maxAttempts})...`,
      );
    }
  });

  renderWorker.on('failed', async (job, err) => {
    if (!job) return;
    const maxAttempts = job.opts.attempts || 1;
    const isFinal = err instanceof UnrecoverableError || job.attemptsMade >= maxAttempts;
    console.error(`[worker:render] Job ${job.id} failed (attempt ${job.attemptsMade}/${maxAttempts}):`, err.message);

    const sb = getSupabaseAdmin();
    await sb
      .from('clips')
      .update({
        status: isFinal ? 'failed' : 'queued',
        render_progress: 0,
        render_error: isFinal ? err.message : `Retrying (${job.attemptsMade + 1}/${maxAttempts}): ${err.message}`,
      })
      .eq('id', job.data.clipId)
      .eq('user_id', job.data.userId);
  });

  console.log('[worker] Listening for video-analysis and clip-render jobs...');

  const shutdown = async (signal: string) => {
    console.log(`[worker] Received ${signal}, closing workers...`);
    await Promise.allSettled([
      analysisWorker.close(),
      renderWorker.close(),
      analysisConn.quit(),
      renderConn.quit(),
    ]);
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startWorker().catch((err) => {
  console.error('[worker] Fatal startup error:', err);
  process.exit(1);
});
