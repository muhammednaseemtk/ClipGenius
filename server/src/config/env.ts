import dotenv from 'dotenv';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const serverRoot = path.resolve(__dirname, '../..');

for (const candidate of [
  path.join(repoRoot, '.env'),
  path.join(serverRoot, '.env'),
  path.join(process.cwd(), '.env'),
]) {
  if (fs.existsSync(candidate)) {
    dotenv.config({ path: candidate, override: false });
  }
}

export type AIProviderName = 'openai' | 'gemini' | 'groq';

function parseIntEnv(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getEnv() {
  const aiProviderRaw = (process.env.AI_PROVIDER || 'openai').toLowerCase();
  const aiProvider: AIProviderName =
    aiProviderRaw === 'gemini' || aiProviderRaw === 'groq' ? aiProviderRaw : 'openai';

  return {
    port: parseIntEnv(process.env.PORT, 4000),
    nodeEnv: process.env.NODE_ENV || 'development',
    frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',

    tempDir: process.env.TEMP_DIR?.trim() || path.join(os.tmpdir(), 'clip-studio-jobs'),
    maxUploadBytes: parseIntEnv(process.env.MAX_UPLOAD_BYTES, 500 * 1024 * 1024),
    maxVideoDurationSeconds: parseIntEnv(process.env.MAX_VIDEO_DURATION_SECONDS, 3600),
    maxConcurrentAnalyses: parseIntEnv(process.env.MAX_CONCURRENT_ANALYSES, 2),
    maxConcurrentRenders: parseIntEnv(process.env.MAX_CONCURRENT_RENDERS, 2),
    jobTtlMs: parseIntEnv(process.env.JOB_TTL_MS, 60 * 60 * 1000),
    postDownloadTtlMs: parseIntEnv(process.env.POST_DOWNLOAD_TTL_MS, 10 * 60 * 1000),
    failedJobTtlMs: parseIntEnv(process.env.FAILED_JOB_TTL_MS, 15 * 60 * 1000),

    aiProvider,
    openaiApiKey: process.env.OPENAI_API_KEY?.trim() || '',
    openaiTranscriptionModel: process.env.OPENAI_TRANSCRIPTION_MODEL?.trim() || 'whisper-1',
    openaiChatModel: process.env.OPENAI_CHAT_MODEL?.trim() || 'gpt-4o-mini',

    geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
    geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite',

    groqApiKey: process.env.GROQ_API_KEY?.trim() || '',
    groqTranscriptionModel:
      process.env.GROQ_TRANSCRIPTION_MODEL?.trim() || 'whisper-large-v3-turbo',
    groqChatModel: process.env.GROQ_CHAT_MODEL?.trim() || 'llama-3.3-70b-versatile',

    ffmpegPath: process.env.FFMPEG_PATH?.trim() || '',
    ffprobePath: process.env.FFPROBE_PATH?.trim() || '',

    enableYtdlp: process.env.ENABLE_YTDLP === 'true',
    ytdlpPath: process.env.YTDLP_PATH?.trim() || 'yt-dlp',
  };
}

export function getMissingConfiguration() {
  const env = getEnv();
  const missingAi: string[] = [];
  if (env.aiProvider === 'openai' && !env.openaiApiKey) {
    missingAi.push('OPENAI_API_KEY');
  } else if (env.aiProvider === 'gemini' && !env.geminiApiKey) {
    missingAi.push('GEMINI_API_KEY');
  } else if (env.aiProvider === 'groq' && !env.groqApiKey) {
    missingAi.push('GROQ_API_KEY');
  }

  return {
    aiConfigured: missingAi.length === 0,
    aiProvider: env.aiProvider,
    missingAi,
  };
}
