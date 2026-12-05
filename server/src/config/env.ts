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
    maxUploadBytes: parseIntEnv(process.env.MAX_UPLOAD_BYTES, 2 * 1024 * 1024 * 1024),
    tempDir: process.env.TEMP_DIR || path.join(os.tmpdir(), 'clip-studio-worker'),

    supabaseUrl: process.env.SUPABASE_URL?.trim() || '',
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY?.trim() || '',
    supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '',
    bucketVideos: process.env.SUPABASE_BUCKET_VIDEOS?.trim() || 'videos',
    bucketClips: process.env.SUPABASE_BUCKET_CLIPS?.trim() || 'clips',
    bucketThumbnails: process.env.SUPABASE_BUCKET_THUMBNAILS?.trim() || 'thumbnails',

    redisUrl: process.env.REDIS_URL?.trim() || '',

    aiProvider,
    openaiApiKey: process.env.OPENAI_API_KEY?.trim() || '',
    openaiTranscriptionModel: process.env.OPENAI_TRANSCRIPTION_MODEL?.trim() || 'whisper-1',
    openaiChatModel: process.env.OPENAI_CHAT_MODEL?.trim() || 'gpt-4o-mini',

    geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
    geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',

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
  const missingSupabase: string[] = [];
  if (!env.supabaseUrl) missingSupabase.push('SUPABASE_URL');
  if (!env.supabaseAnonKey) missingSupabase.push('SUPABASE_ANON_KEY');
  if (!env.supabaseServiceRoleKey) missingSupabase.push('SUPABASE_SERVICE_ROLE_KEY');

  const missingRedis: string[] = [];
  if (!env.redisUrl) missingRedis.push('REDIS_URL');

  const missingAi: string[] = [];
  if (env.aiProvider === 'openai' && !env.openaiApiKey) {
    missingAi.push('OPENAI_API_KEY');
  } else if (env.aiProvider === 'gemini' && !env.geminiApiKey) {
    missingAi.push('GEMINI_API_KEY');
  } else if (env.aiProvider === 'groq' && !env.groqApiKey) {
    missingAi.push('GROQ_API_KEY');
  }

  return {
    supabaseConfigured: missingSupabase.length === 0,
    redisConfigured: missingRedis.length === 0,
    aiConfigured: missingAi.length === 0,
    aiProvider: env.aiProvider,
    missingSupabase,
    missingRedis,
    missingAi,
  };
}
