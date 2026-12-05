import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkFfmpegCapabilities,
  extractAudioChunks,
  extractThumbnail,
  probeVideo,
  renderClip,
  resolveFfmpegPath,
} from '../services/ffmpeg.js';
import { generateAss, generateSrt } from '../services/subtitles.js';

describe('FFmpeg and FFprobe real media processing', () => {
  let tmpDir: string;
  let sampleVideoPath: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-studio-ffmpeg-test-'));
    sampleVideoPath = path.join(tmpDir, 'sample-1080p.mp4');

    const ffmpegBin = resolveFfmpegPath();
    const res = spawnSync(
      ffmpegBin,
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1920x1080:rate=30:duration=6',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=6',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        sampleVideoPath,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    if (res.status !== 0) {
      throw new Error(`Failed to generate test fixture video: ${res.stderr}`);
    }
  }, 60_000);

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('detects available FFmpeg, FFprobe, libx264, and libass capabilities', async () => {
    const caps = await checkFfmpegCapabilities(true);
    expect(caps.ffmpegAvailable).toBe(true);
    expect(caps.ffprobeAvailable).toBe(true);
    expect(caps.hasLibx264).toBe(true);
    expect(caps.hasLibass).toBe(true);
  });

  it('probes video dimensions, fps, duration, and audio stream accurately', async () => {
    const info = await probeVideo(sampleVideoPath);
    expect(info.width).toBe(1920);
    expect(info.height).toBe(1080);
    expect(info.hasAudio).toBe(true);
    expect(info.durationSeconds).toBeGreaterThan(5.8);
    expect(info.durationSeconds).toBeLessThan(6.3);
    expect(info.fps).toBeCloseTo(30, 0);
  });

  it('extracts a valid JPEG thumbnail', async () => {
    const thumbPath = path.join(tmpDir, 'thumb.jpg');
    await extractThumbnail(sampleVideoPath, 2.5, thumbPath);
    expect(fs.existsSync(thumbPath)).toBe(true);
    const bytes = fs.readFileSync(thumbPath);
    expect(bytes.length).toBeGreaterThan(1000);
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
  });

  it('extracts mono MP3 audio chunks with accurate durations', async () => {
    const chunksDir = path.join(tmpDir, 'chunks');
    const chunks = await extractAudioChunks(sampleVideoPath, chunksDir, 1200);
    expect(chunks.length).toBe(1);
    expect(chunks[0]!.startOffsetSeconds).toBe(0);
    expect(chunks[0]!.durationSeconds).toBeGreaterThan(5.5);
    expect(fs.existsSync(chunks[0]!.filePath)).toBe(true);
  });

  it('renders 9:16 1080p MP4 with accurate trim, audio preservation, and burned-in ASS subtitles', async () => {
    const cleanPath = path.join(tmpDir, 'clip-916-clean.mp4');
    const subPath = path.join(tmpDir, 'clip-916-sub.mp4');
    const assPath = path.join(tmpDir, 'subs.ass');

    const cues = [
      { id: 'c1', start: 0.2, end: 1.5, text: 'First hook line' },
      { id: 'c2', start: 1.6, end: 3.0, text: 'Second captioned line' },
    ];
    fs.writeFileSync(assPath, generateAss(cues, 1080, 1920), 'utf8');
    expect(generateSrt(cues)).toContain('00:00:00,200 --> 00:00:01,500');

    const progressUpdates: number[] = [];
    await renderClip({
      inputPath: sampleVideoPath,
      outputCleanPath: cleanPath,
      outputSubtitledPath: subPath,
      subtitleAssPath: assPath,
      startTime: 1.0,
      endTime: 4.2,
      aspectRatio: '9:16',
      resolution: '1080p',
      hasAudio: true,
      onProgress: (p) => progressUpdates.push(p),
    });

    expect(progressUpdates[progressUpdates.length - 1]).toBe(100);
    expect(fs.existsSync(cleanPath)).toBe(true);
    expect(fs.existsSync(subPath)).toBe(true);

    const [cleanProbe, subProbe] = await Promise.all([probeVideo(cleanPath), probeVideo(subPath)]);
    expect(cleanProbe.width).toBe(1080);
    expect(cleanProbe.height).toBe(1920);
    expect(cleanProbe.hasAudio).toBe(true);
    expect(cleanProbe.durationSeconds).toBeGreaterThan(3.0);
    expect(cleanProbe.durationSeconds).toBeLessThan(3.5);

    expect(subProbe.width).toBe(1080);
    expect(subProbe.height).toBe(1920);
    expect(subProbe.hasAudio).toBe(true);
    expect(subProbe.durationSeconds).toBeGreaterThan(3.0);
    expect(subProbe.durationSeconds).toBeLessThan(3.5);
  }, 60_000);

  it('renders 16:9 720p and 1:1 720p MP4 outputs accurately', async () => {
    const out169 = path.join(tmpDir, 'clip-169-720p.mp4');
    const out11 = path.join(tmpDir, 'clip-11-720p.mp4');

    await renderClip({
      inputPath: sampleVideoPath,
      outputCleanPath: out169,
      startTime: 0.5,
      endTime: 3.0,
      aspectRatio: '16:9',
      resolution: '720p',
      hasAudio: true,
    });

    await renderClip({
      inputPath: sampleVideoPath,
      outputCleanPath: out11,
      startTime: 2.0,
      endTime: 5.0,
      aspectRatio: '1:1',
      resolution: '720p',
      hasAudio: true,
    });

    const [p169, p11] = await Promise.all([probeVideo(out169), probeVideo(out11)]);
    expect(p169.width).toBe(1280);
    expect(p169.height).toBe(720);
    expect(p169.hasAudio).toBe(true);
    expect(p169.durationSeconds).toBeGreaterThan(2.3);
    expect(p169.durationSeconds).toBeLessThan(2.8);

    expect(p11.width).toBe(720);
    expect(p11.height).toBe(720);
    expect(p11.hasAudio).toBe(true);
    expect(p11.durationSeconds).toBeGreaterThan(2.8);
    expect(p11.durationSeconds).toBeLessThan(3.3);
  }, 60_000);
});
