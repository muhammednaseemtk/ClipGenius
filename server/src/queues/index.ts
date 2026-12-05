import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { getEnv, getMissingConfiguration } from '../config/env.js';

export const VIDEO_ANALYSIS_QUEUE = 'video-analysis';
export const CLIP_RENDER_QUEUE = 'clip-render';

export interface VideoAnalysisJobData {
  projectId: string;
  userId: string;
}

export interface ClipRenderJobData {
  clipId: string;
  projectId: string;
  userId: string;
}

let sharedConnection: Redis | null = null;
let analysisQueue: Queue<VideoAnalysisJobData> | null = null;
let renderQueue: Queue<ClipRenderJobData> | null = null;

export function createRedisConnection(): Redis {
  const cfg = getMissingConfiguration();
  if (!cfg.redisConfigured) {
    throw new Error(`Redis is not configured. Missing: ${cfg.missingRedis.join(', ')}`);
  }
  const env = getEnv();
  return new Redis(env.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: true,
  });
}

export async function getRedisConnection(): Promise<Redis> {
  if (!sharedConnection) {
    sharedConnection = createRedisConnection();
  }
  if (sharedConnection.status === 'wait') {
    await sharedConnection.connect();
  }
  return sharedConnection;
}

export async function getAnalysisQueue(): Promise<Queue<VideoAnalysisJobData>> {
  const conn = await getRedisConnection();
  if (!analysisQueue) {
    analysisQueue = new Queue<VideoAnalysisJobData>(VIDEO_ANALYSIS_QUEUE, {
      connection: conn,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 3000 },
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 200 },
      },
    });
  }
  return analysisQueue;
}

export async function getRenderQueue(): Promise<Queue<ClipRenderJobData>> {
  const conn = await getRedisConnection();
  if (!renderQueue) {
    renderQueue = new Queue<ClipRenderJobData>(CLIP_RENDER_QUEUE, {
      connection: conn,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: { count: 500 },
        removeOnFail: { count: 200 },
      },
    });
  }
  return renderQueue;
}

export async function checkRedisConnectivity(): Promise<{ ok: boolean; error?: string }> {
  const cfg = getMissingConfiguration();
  if (!cfg.redisConfigured) {
    return { ok: false, error: `Missing: ${cfg.missingRedis.join(', ')}` };
  }
  try {
    const conn = await getRedisConnection();
    const pong = await Promise.race([
      conn.ping(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Redis ping timeout after 2500ms')), 2500),
      ),
    ]);
    return { ok: pong === 'PONG' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([
    analysisQueue?.close(),
    renderQueue?.close(),
    sharedConnection?.quit(),
  ]);
  analysisQueue = null;
  renderQueue = null;
  sharedConnection = null;
}
