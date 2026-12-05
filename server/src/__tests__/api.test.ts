import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { resolveFfmpegPath } from '../services/ffmpeg.js';
import { workspaceStore } from '../services/workspaceStore.js';

describe('Express API ephemeral upload, render, MP4/ZIP download, and cleanup', () => {
  let tmpDir: string;
  let sampleMp4: string;
  let prevTempDir: string | undefined;
  let prevAiProvider: string | undefined;
  let prevOpenAiKey: string | undefined;
  let prevGeminiKey: string | undefined;
  let prevGroqKey: string | undefined;

  beforeAll(() => {
    prevTempDir = process.env.TEMP_DIR;
    prevAiProvider = process.env.AI_PROVIDER;
    prevOpenAiKey = process.env.OPENAI_API_KEY;
    prevGeminiKey = process.env.GEMINI_API_KEY;
    prevGroqKey = process.env.GROQ_API_KEY;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-studio-api-test-'));
    process.env.TEMP_DIR = path.join(tmpDir, 'jobs');
    sampleMp4 = path.join(tmpDir, 'sample.mp4');

    const res = spawnSync(
      resolveFfmpegPath(),
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=30:duration=5',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=5',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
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
  }, 60_000);

  afterAll(() => {
    vi.restoreAllMocks();
    workspaceStore.shutdown();
    if (prevTempDir === undefined) delete process.env.TEMP_DIR;
    else process.env.TEMP_DIR = prevTempDir;
    if (prevAiProvider === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = prevAiProvider;
    if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAiKey;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroqKey;
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('GET /api/health reports FFmpeg readiness and AI configuration status', async () => {
    const app = createApp();
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.services.ffmpeg.ffmpegAvailable).toBe(true);
    expect(res.body.services.ffmpeg.ffprobeAvailable).toBe(true);
    expect(res.body.services.ffmpeg.hasLibass).toBe(true);
    expect(res.body.services.ffmpeg.hasLibx264).toBe(true);
    expect(res.body.limits.maxUploadBytes).toBeGreaterThan(0);
    expect(res.body.limits.maxVideoDurationSeconds).toBeGreaterThan(0);
  });

  it('rejects upload and URL import with 503 when AI provider API key is missing', async () => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
    const app = createApp();

    const uploadRes = await request(app)
      .post('/api/jobs/upload')
      .attach('video', sampleMp4);
    expect(uploadRes.status).toBe(503);
    expect(uploadRes.body.error.code).toBe('MISSING_AI_CONFIG');

    const urlRes = await request(app)
      .post('/api/jobs/from-url')
      .send({ url: 'https://8.8.8.8/sample.mp4' });
    expect(urlRes.status).toBe(503);
    expect(urlRes.body.error.code).toBe('MISSING_AI_CONFIG');

    const badUrlRes = await request(app)
      .post('/api/jobs/from-url')
      .send({ url: 'http://127.0.0.1/private.mp4' });
    expect(badUrlRes.status).toBe(400);
  });

  it('executes full HTTP upload -> FFmpeg render -> Range stream -> MP4/ZIP download -> cleanup (with AI transcription/hook calls stubbed)', async () => {
    process.env.AI_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'test-key-for-local-pipeline-check';
    const aiMod = await import('../services/ai.js');

    vi.spyOn(aiMod, 'transcribeAudioChunks').mockResolvedValue({
      provider: 'openai:whisper-1',
      language: 'en',
      fullText: 'This is a real test video clip with clear timestamps.',
      segments: [
        { id: 'seg-1', start: 0.2, end: 2.2, text: 'This is a real test video' },
        { id: 'seg-2', start: 2.2, end: 4.4, text: 'clip with clear timestamps.' },
      ],
    });

    vi.spyOn(aiMod, 'detectHooksFromTranscript').mockResolvedValue([
      {
        title: 'Strong Opening Moment',
        start_time: 0.5,
        end_time: 3.5,
        description: 'Demonstrates clip trimming and subtitle rendering.',
        hook_explanation: 'Opens directly on key statement.',
        category: 'hook',
        score: 94,
      },
    ]);

    const app = createApp();

    // 1. Multipart Upload
    const upRes = await request(app)
      .post('/api/jobs/upload')
      .field('title', 'Live Pipeline Video')
      .attach('video', sampleMp4);

    expect(upRes.status).toBe(201);
    const jobId = upRes.body.job.id as string;
    const accessToken = upRes.body.accessToken as string;
    expect(jobId).toBeTruthy();
    expect(accessToken).toBeTruthy();

    // Unauthorized access without token must be rejected
    const unauthRes = await request(app).get(`/api/jobs/${jobId}`);
    expect(unauthRes.status).toBe(404);

    // 2. Poll until analysis finishes (real FFprobe, audio extraction, thumbnail generation)
    let jobData = upRes.body.job;
    for (let i = 0; i < 40; i++) {
      const poll = await request(app)
        .get(`/api/jobs/${jobId}`)
        .set('X-Job-Token', accessToken);
      expect(poll.status).toBe(200);
      jobData = poll.body.job;
      if (jobData.status === 'ready' || jobData.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 200));
    }

    expect(jobData.status).toBe('ready');
    expect(jobData.clips).toHaveLength(1);
    const clipId = jobData.clips[0].id as string;

    // Verify thumbnail serves real JPEG
    const thumbRes = await request(app)
      .get(jobData.clips[0].thumbnail_url);
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers['content-type']).toContain('image/jpeg');

    // 3. Edit clip to 9:16 720p and trigger real FFmpeg render
    const patchRes = await request(app)
      .patch(`/api/jobs/${jobId}/clips/${clipId}`)
      .set('X-Job-Token', accessToken)
      .send({ aspect_ratio: '9:16', resolution: '720p', captions_enabled: true });
    expect(patchRes.status).toBe(200);

    const renderRes = await request(app)
      .post(`/api/jobs/${jobId}/clips/${clipId}/render`)
      .set('X-Job-Token', accessToken);
    expect(renderRes.status).toBe(200);

    let renderedClip = renderRes.body.clip;
    for (let i = 0; i < 60; i++) {
      const poll = await request(app)
        .get(`/api/jobs/${jobId}`)
        .set('X-Job-Token', accessToken);
      renderedClip = poll.body.job.clips[0];
      if (renderedClip.status === 'ready' || renderedClip.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(renderedClip.status).toBe('ready');

    // 4. Verify HTTP Range video streaming preview
    const streamRes = await request(app)
      .get(renderedClip.subtitled_video_url)
      .set('Range', 'bytes=0-1023');
    expect(streamRes.status).toBe(206);
    expect(streamRes.headers['content-type']).toContain('video/mp4');

    // 5. Verify individual MP4 downloads (subtitled & clean) return valid MP4 bytes
    const dlSubRes = await request(app)
      .get(`/api/jobs/${jobId}/clips/${clipId}/download?variant=subtitled`)
      .set('X-Job-Token', accessToken)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dlSubRes.status).toBe(200);
    expect(dlSubRes.headers['content-type']).toContain('video/mp4');
    expect((dlSubRes.body as Buffer).subarray(4, 8).toString('ascii')).toBe('ftyp');

    const dlCleanRes = await request(app)
      .get(`/api/jobs/${jobId}/clips/${clipId}/download?variant=clean`)
      .set('X-Job-Token', accessToken)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dlCleanRes.status).toBe(200);
    expect((dlCleanRes.body as Buffer).subarray(4, 8).toString('ascii')).toBe('ftyp');

    // 6. Verify batch ZIP download with immediate cleanup=true deletes workspace on finish
    const zipRes = await request(app)
      .post(`/api/jobs/${jobId}/download-bundle`)
      .set('X-Job-Token', accessToken)
      .send({ clipIds: [clipId], variant: 'subtitled', cleanup: true })
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers['content-type']).toContain('application/zip');
    expect((zipRes.body as Buffer).subarray(0, 2).toString('ascii')).toBe('PK');

    // Allow finish listener to run deferred delete
    await new Promise((r) => setTimeout(r, 100));
    const afterCleanup = await request(app)
      .get(`/api/jobs/${jobId}`)
      .set('X-Job-Token', accessToken);
    expect(afterCleanup.status).toBe(404);
  }, 60_000);
});
