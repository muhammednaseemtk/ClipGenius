import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { getEnv, getMissingConfiguration } from './config/env.js';
import { checkRedisConnectivity } from './queues/index.js';
import { clipsRouter } from './routes/clips.js';
import { projectsRouter } from './routes/projects.js';
import { settingsRouter } from './routes/settings.js';
import { checkFfmpegCapabilities } from './services/ffmpeg.js';
import { checkSupabaseConnectivity } from './services/supabase.js';

export function createApp() {
  const app = express();
  const env = getEnv();

  app.use(helmet());
  app.use(
    cors({
      origin: env.frontendUrl ? env.frontendUrl.split(',').map((s) => s.trim()) : true,
      credentials: true,
    }),
  );
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', async (_req: Request, res: Response) => {
    const cfg = getMissingConfiguration();
    const [ffmpeg, supabase, redis] = await Promise.all([
      checkFfmpegCapabilities(),
      checkSupabaseConnectivity(),
      checkRedisConnectivity(),
    ]);

    const ready =
      cfg.supabaseConfigured &&
      supabase.ok &&
      cfg.redisConfigured &&
      redis.ok &&
      cfg.aiConfigured &&
      ffmpeg.ffmpegAvailable &&
      ffmpeg.ffprobeAvailable;

    res.status(200).json({
      ok: ready,
      services: {
        supabase: {
          configured: cfg.supabaseConfigured,
          connected: supabase.ok,
          error: supabase.error || null,
          missing: cfg.missingSupabase,
        },
        redis: {
          configured: cfg.redisConfigured,
          connected: redis.ok,
          error: redis.error || null,
          missing: cfg.missingRedis,
        },
        ai: {
          provider: cfg.aiProvider,
          configured: cfg.aiConfigured,
          missing: cfg.missingAi,
        },
        ffmpeg: {
          ffmpegAvailable: ffmpeg.ffmpegAvailable,
          ffprobeAvailable: ffmpeg.ffprobeAvailable,
          hasLibass: ffmpeg.hasLibass,
          hasLibx264: ffmpeg.hasLibx264,
          version: ffmpeg.ffmpegVersion,
        },
      },
      limits: {
        maxUploadBytes: env.maxUploadBytes,
        ytdlpEnabled: env.enableYtdlp,
      },
    });
  });

  app.use('/api/projects', projectsRouter);
  app.use('/api/clips', clipsRouter);
  app.use('/api/settings', settingsRouter);

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[API Error]', err);
    if (!res.headersSent) {
      res.status(500).json({
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'Unexpected server error.',
        },
      });
    }
  });

  return app;
}
