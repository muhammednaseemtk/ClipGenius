import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { resolveFfmpegPath } from '../services/ffmpeg.js';

describe('Express API health, validation, access controls, and MP4/ZIP downloads', () => {
  const app = createApp();
  let tmpDir: string;
  let sampleMp4: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-studio-api-test-'));
    sampleMp4 = path.join(tmpDir, 'rendered.mp4');
    const res = spawnSync(
      resolveFfmpegPath(),
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=320x568:d=1',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=stereo:d=1',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-c:a',
        'aac',
        '-shortest',
        sampleMp4,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    if (res.status !== 0) {
      throw new Error(`Failed to create sample MP4 fixture: ${res.stderr}`);
    }
  }, 30_000);

  afterAll(() => {
    vi.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('GET /api/health returns accurate service and FFmpeg diagnostics', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.services.ffmpeg.ffmpegAvailable).toBe(true);
    expect(res.body.services.ffmpeg.ffprobeAvailable).toBe(true);
    expect(res.body.services.ffmpeg.hasLibass).toBe(true);
    expect(res.body.services.ffmpeg.hasLibx264).toBe(true);
    expect(typeof res.body.services.supabase.configured).toBe('boolean');
    expect(typeof res.body.services.redis.configured).toBe('boolean');
    expect(typeof res.body.services.ai.configured).toBe('boolean');
  });

  it('rejects unauthenticated requests to protected endpoints (401 or 503 when unconfigured)', async () => {
    const res = await request(app).get('/api/projects');
    expect([401, 503]).toContain(res.status);
    expect(res.body.error).toBeDefined();

    const clipsRes = await request(app).get('/api/clips');
    expect([401, 503]).toContain(clipsRes.status);

    const downloadRes = await request(app).get('/api/clips/00000000-0000-0000-0000-000000000000/download');
    expect([401, 503]).toContain(downloadRes.status);
  });

  it('streams real MP4 bytes and ZIP bundles when authenticated and clip is rendered (mocked Supabase layer)', async () => {
    const envMod = await import('../config/env.js');
    const sbMod = await import('../services/supabase.js');

    vi.spyOn(envMod, 'getMissingConfiguration').mockReturnValue({
      supabaseConfigured: true,
      redisConfigured: true,
      aiConfigured: true,
      aiProvider: 'openai',
      missingSupabase: [],
      missingRedis: [],
      missingAi: [],
    });

    vi.spyOn(sbMod, 'verifyBearerToken').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
    } as never);

    const clipRecord = {
      id: '11111111-1111-4111-8111-111111111111',
      project_id: '22222222-2222-4222-8222-222222222222',
      user_id: 'user-123',
      title: 'Test Clip',
      description: 'desc',
      hook_explanation: 'hook',
      category: 'hook',
      score: 90,
      start_time: 0,
      end_time: 1,
      aspect_ratio: '9:16',
      resolution: '720p',
      captions_enabled: true,
      subtitles: [],
      thumbnail_path: null,
      status: 'ready',
      render_progress: 100,
      render_job_id: null,
      render_error: null,
      output_path_subtitled: 'user-123/proj/clip-sub.mp4',
      output_path_clean: 'user-123/proj/clip-clean.mp4',
      output_srt_path: null,
      output_size_bytes: fs.statSync(sampleMp4).size,
      rendered_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    vi.spyOn(sbMod, 'getOwnedClip').mockResolvedValue(clipRecord as never);
    vi.spyOn(sbMod, 'createSignedReadUrl').mockResolvedValue('https://storage.example.test/clip.mp4');

    const mp4Buffer = fs.readFileSync(sampleMp4);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(mp4Buffer, {
        status: 200,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(mp4Buffer.length),
        },
      });
    });

    // Test individual MP4 download stream
    const dlRes = await request(app)
      .get(`/api/clips/${clipRecord.id}/download?variant=subtitled`)
      .set('Authorization', 'Bearer valid-test-token')
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(dlRes.status).toBe(200);
    expect(dlRes.headers['content-type']).toContain('video/mp4');
    expect(dlRes.headers['content-disposition']).toContain('attachment;');
    expect(dlRes.headers['content-disposition']).toContain('Test-Clip-9x16-720p-subtitled.mp4');
    const bodyBuf = dlRes.body as Buffer;
    expect(bodyBuf.length).toBe(mp4Buffer.length);
    expect(bodyBuf.subarray(4, 8).toString('ascii')).toBe('ftyp');

    // Test owner mismatch returns 404
    vi.spyOn(sbMod, 'getOwnedClip').mockResolvedValueOnce(null);
    const forbiddenRes = await request(app)
      .get(`/api/clips/${clipRecord.id}/download?variant=clean`)
      .set('Authorization', 'Bearer valid-test-token');
    expect(forbiddenRes.status).toBe(404);

    // Test batch ZIP bundle download
    vi.spyOn(sbMod, 'getSupabaseAdmin').mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            in: async () => ({ data: [clipRecord], error: null }),
          }),
        }),
      }),
    } as never);

    const zipRes = await request(app)
      .post('/api/clips/download-bundle')
      .set('Authorization', 'Bearer valid-test-token')
      .send({ clipIds: [clipRecord.id], variant: 'clean' })
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(zipRes.status).toBe(200);
    expect(zipRes.headers['content-type']).toContain('application/zip');
    const zipBuf = zipRes.body as Buffer;
    // Standard ZIP file signature PK\x03\x04
    expect(zipBuf.subarray(0, 2).toString('ascii')).toBe('PK');
  });
});
