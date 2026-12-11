import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { getEnv, getMissingConfiguration } from './config/env.js';
import { jobsRouter } from './routes/jobs.js';
import { checkFfmpegCapabilities } from './services/ffmpeg.js';
import { analysisQueue, renderQueue } from './services/processor.js';
import { workspaceStore } from './services/workspaceStore.js';

export function createApp() {
  const app = express();
  const env = getEnv();

  workspaceStore.init();

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        const allowed = env.frontendUrl
          ? env.frontendUrl.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
        if (allowed.includes(origin) || /\.vercel\.app$/i.test(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: false,
    }),
  );
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => {
    console.log(`[request] ${req.method} ${req.originalUrl}`);
    next();
  });

  app.get('/api/health', async (_req: Request, res: Response) => {
    const cfg = getMissingConfiguration();
    const ffmpeg = await checkFfmpegCapabilities();
    const ready = cfg.aiConfigured && ffmpeg.ffmpegAvailable && ffmpeg.ffprobeAvailable;

    res.status(200).json({
      ok: ready,
      services: {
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
        queue: {
          analysis: analysisQueue.getStats(),
          render: renderQueue.getStats(),
        },
      },
      limits: {
        maxUploadBytes: env.maxUploadBytes,
        maxVideoDurationSeconds: env.maxVideoDurationSeconds,
        jobTtlMs: env.jobTtlMs,
        postDownloadTtlMs: env.postDownloadTtlMs,
        ytdlpEnabled: env.enableYtdlp,
      },
    });
  });

  app.use('/api/jobs', jobsRouter);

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
