import { createApp } from './app.js';
import { getEnv, getMissingConfiguration } from './config/env.js';
import { checkFfmpegCapabilities } from './services/ffmpeg.js';
import { workspaceStore } from './services/workspaceStore.js';

const env = getEnv();
const app = createApp();

const server = app.listen(env.port, '127.0.0.1', async () => {
  const cfg = getMissingConfiguration();
  const ff = await checkFfmpegCapabilities();

  console.log(`[api] Listening on http://localhost:${env.port}`);
  console.log(`[api] Temp workspace dir: ${workspaceStore.baseDir}`);
  console.log(
    `[api] FFmpeg: ${ff.ffmpegAvailable ? 'ready' : 'MISSING'}, FFprobe: ${ff.ffprobeAvailable ? 'ready' : 'MISSING'}, libass: ${ff.hasLibass ? 'yes' : 'no'}`,
  );
  if (!cfg.aiConfigured) {
    console.warn(
      `[api] Missing AI (${cfg.aiProvider}) env vars: ${cfg.missingAi.join(', ')}`,
    );
  }
});

function shutdown(signal: string) {
  console.log(`[api] Received ${signal}, shutting down...`);
  workspaceStore.shutdown();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
