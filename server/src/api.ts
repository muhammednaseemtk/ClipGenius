import { createApp } from './app.js';
import { getEnv, getMissingConfiguration } from './config/env.js';
import { closeQueues } from './queues/index.js';
import { checkFfmpegCapabilities } from './services/ffmpeg.js';

const env = getEnv();
const app = createApp();

const server = app.listen(env.port, async () => {
  const cfg = getMissingConfiguration();
  const ff = await checkFfmpegCapabilities();

  console.log(`[api] Listening on http://localhost:${env.port}`);
  console.log(
    `[api] FFmpeg: ${ff.ffmpegAvailable ? 'ready' : 'MISSING'}, FFprobe: ${ff.ffprobeAvailable ? 'ready' : 'MISSING'}, libass: ${ff.hasLibass ? 'yes' : 'no'}`,
  );
  if (!cfg.supabaseConfigured) {
    console.warn(`[api] Missing Supabase env vars: ${cfg.missingSupabase.join(', ')}`);
  }
  if (!cfg.redisConfigured) {
    console.warn(`[api] Missing Redis env vars: ${cfg.missingRedis.join(', ')}`);
  }
  if (!cfg.aiConfigured) {
    console.warn(
      `[api] Missing AI (${cfg.aiProvider}) env vars: ${cfg.missingAi.join(', ')}`,
    );
  }
});

async function shutdown(signal: string) {
  console.log(`[api] Received ${signal}, shutting down...`);
  server.close(async () => {
    await closeQueues();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
