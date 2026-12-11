import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { getEnv } from '../config/env.js';
import type { AspectRatio, ExportResolution, VideoProbeInfo } from '../types/domain.js';

export function resolveFfmpegPath(): string {
  const envPath = getEnv().ffmpegPath;
  if (envPath) return envPath;
  const bundled: unknown = ffmpegStatic;
  if (typeof bundled === 'string' && bundled.length > 0) {
    return bundled;
  }
  return 'ffmpeg';
}

export function resolveFfprobePath(): string {
  const envPath = getEnv().ffprobePath;
  if (envPath) return envPath;
  if (ffprobeStatic && typeof ffprobeStatic.path === 'string' && ffprobeStatic.path.length > 0) {
    return ffprobeStatic.path;
  }
  return 'ffprobe';
}

export function getTargetDimensions(
  aspectRatio: AspectRatio,
  resolution: ExportResolution,
): { width: number; height: number } {
  if (aspectRatio === '9:16') {
    return resolution === '1080p' ? { width: 1080, height: 1920 } : { width: 720, height: 1280 };
  }
  if (aspectRatio === '1:1') {
    return resolution === '1080p' ? { width: 1080, height: 1080 } : { width: 720, height: 720 };
  }
  return resolution === '1080p' ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
}

interface SpawnResult {
  stdout: string;
  stderr: string;
  code: number;
}

function runBinary(
  binary: string,
  args: string[],
  options?: { cwd?: string; onStdoutLine?: (line: string) => void },
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: options?.cwd,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let lineBuffer = '';

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (options?.onStdoutLine) {
        lineBuffer += text;
        const parts = lineBuffer.split(/\r?\n/);
        lineBuffer = parts.pop() || '';
        for (const line of parts) {
          options.onStdoutLine(line);
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      reject(new Error(`Failed to execute ${binary}: ${err.message}`));
    });

    child.on('close', (code) => {
      if (lineBuffer && options?.onStdoutLine) {
        options.onStdoutLine(lineBuffer);
      }
      resolve({ stdout, stderr, code: code ?? 1 });
    });
  });
}

let cachedCapabilities: {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  hasLibass: boolean;
  hasLibx264: boolean;
  ffmpegVersion: string | null;
} | null = null;

export async function checkFfmpegCapabilities(forceRefresh = false) {
  if (cachedCapabilities && !forceRefresh) {
    return cachedCapabilities;
  }

  const ffmpegBin = resolveFfmpegPath();
  const ffprobeBin = resolveFfprobePath();

  let ffmpegAvailable = false;
  let ffprobeAvailable = false;
  let hasLibass = false;
  let hasLibx264 = false;
  let ffmpegVersion: string | null = null;

  try {
    const ver = await runBinary(ffmpegBin, ['-version']);
    if (ver.code === 0) {
      ffmpegAvailable = true;
      ffmpegVersion = ver.stdout.split(/\r?\n/)[0]?.trim() || null;
      const filters = await runBinary(ffmpegBin, ['-hide_banner', '-filters']);
      hasLibass = /\bass\b/.test(filters.stdout) || /\bsubtitles\b/.test(filters.stdout);
      const encoders = await runBinary(ffmpegBin, ['-hide_banner', '-encoders']);
      hasLibx264 = /\blibx264\b/.test(encoders.stdout);
    }
  } catch {
    ffmpegAvailable = false;
  }

  try {
    const probeVer = await runBinary(ffprobeBin, ['-version']);
    ffprobeAvailable = probeVer.code === 0;
  } catch {
    ffprobeAvailable = false;
  }

  cachedCapabilities = {
    ffmpegAvailable,
    ffprobeAvailable,
    hasLibass,
    hasLibx264,
    ffmpegVersion,
  };
  return cachedCapabilities;
}

function parseFps(rateStr: string | undefined): number {
  if (!rateStr) return 30;
  const parts = rateStr.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Number((num / den).toFixed(3));
    }
  }
  const single = Number(rateStr);
  return Number.isFinite(single) && single > 0 ? Number(single.toFixed(3)) : 30;
}

function parseDurationTag(raw: string | undefined): number {
  if (!raw) return 0;
  const match = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(raw.trim());
  if (!match) return 0;
  const hrs = Number(match[1]);
  const mins = Number(match[2]);
  const secs = Number(match[3]);
  return hrs * 3600 + mins * 60 + secs;
}

export async function probeVideo(filePath: string): Promise<VideoProbeInfo> {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Video file not found: ${filePath}`);
  }
  const ffprobeBin = resolveFfprobePath();
  const res = await runBinary(ffprobeBin, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);

  if (res.code !== 0) {
    throw new Error(`ffprobe failed (${res.code}): ${res.stderr.trim() || 'Unknown error'}`);
  }

  const parsed = JSON.parse(res.stdout) as {
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      avg_frame_rate?: string;
      r_frame_rate?: string;
      duration?: string;
      tags?: Record<string, string | undefined>;
    }>;
    format?: {
      duration?: string;
      size?: string;
      format_name?: string;
    };
  };

  const streams = parsed.streams || [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  if (!videoStream || !videoStream.width || !videoStream.height) {
    throw new Error('File does not contain a valid video stream.');
  }

  const tagDuration = parseDurationTag(
    videoStream.tags?.DURATION || videoStream.tags?.duration,
  );
  const durationSeconds = Number(
    parsed.format?.duration || videoStream.duration || tagDuration || 0,
  );
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Could not determine a valid video duration.');
  }

  const statSize = fs.statSync(filePath).size;
  const sizeBytes = Number(parsed.format?.size || statSize) || statSize;

  return {
    durationSeconds: Number(durationSeconds.toFixed(3)),
    width: videoStream.width,
    height: videoStream.height,
    fps: parseFps(videoStream.avg_frame_rate || videoStream.r_frame_rate),
    hasAudio: Boolean(audioStream),
    videoCodec: videoStream.codec_name || null,
    audioCodec: audioStream?.codec_name || null,
    formatName: parsed.format?.format_name || null,
    sizeBytes,
  };
}

export async function extractThumbnail(
  inputPath: string,
  timestampSeconds: number,
  outputPath: string,
): Promise<void> {
  const ffmpegBin = resolveFfmpegPath();
  const safeTs = Math.max(0, timestampSeconds);

  const attempt = async (ts: number) =>
    runBinary(ffmpegBin, [
      '-y',
      '-ss',
      ts.toFixed(3),
      '-i',
      inputPath,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      '-vf',
      "scale='min(960,iw)':-2",
      outputPath,
    ]);

  const first = await attempt(safeTs);
  if (first.code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
    return;
  }

  const fallback = await attempt(0);
  if (fallback.code !== 0 || !fs.existsSync(outputPath)) {
    throw new Error(`Thumbnail extraction failed: ${fallback.stderr.slice(-400)}`);
  }
}

export interface AudioChunk {
  filePath: string;
  startOffsetSeconds: number;
  durationSeconds: number;
}

/**
 * Extracts mono 16kHz MP3 audio split into <= 20-minute chunks so transcription APIs
 * with file size limits (e.g. 25MB Whisper limit) handle arbitrarily long videos reliably.
 */
export async function extractAudioChunks(
  inputPath: string,
  outDir: string,
  chunkDurationSeconds = 1200,
): Promise<AudioChunk[]> {
  fs.mkdirSync(outDir, { recursive: true });
  const ffmpegBin = resolveFfmpegPath();
  const ffprobeBin = resolveFfprobePath();
  const pattern = path.join(outDir, 'chunk_%03d.mp3');

  const res = await runBinary(ffmpegBin, [
    '-y',
    '-i',
    inputPath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-b:a',
    '64k',
    '-f',
    'segment',
    '-segment_time',
    String(chunkDurationSeconds),
    '-reset_timestamps',
    '1',
    pattern,
  ]);

  if (res.code !== 0) {
    throw new Error(`Audio extraction failed: ${res.stderr.slice(-500)}`);
  }

  const files = fs
    .readdirSync(outDir)
    .filter((f) => /^chunk_\d+\.mp3$/i.test(f))
    .sort()
    .map((f) => path.join(outDir, f));

  if (files.length === 0) {
    throw new Error('No audio chunks were produced from the video.');
  }

  const chunks: AudioChunk[] = [];
  let offset = 0;

  for (const filePath of files) {
    const probeRes = await runBinary(ffprobeBin, [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      filePath,
    ]);
    const data = JSON.parse(probeRes.stdout || '{}') as { format?: { duration?: string } };
    const duration = Number(data.format?.duration || 0);
    chunks.push({
      filePath,
      startOffsetSeconds: Number(offset.toFixed(3)),
      durationSeconds: Number.isFinite(duration) ? duration : 0,
    });
    offset += Number.isFinite(duration) ? duration : 0;
  }

  return chunks;
}

export interface RenderClipOptions {
  inputPath: string;
  outputCleanPath: string;
  outputSubtitledPath?: string;
  subtitleAssPath?: string;
  startTime: number;
  endTime: number;
  aspectRatio: AspectRatio;
  resolution: ExportResolution;
  hasAudio: boolean;
  onProgress?: (percent: number) => void;
}

async function runFfmpegWithProgress(
  args: string[],
  durationSeconds: number,
  options?: { cwd?: string; onProgress?: (percent: number) => void },
): Promise<void> {
  const ffmpegBin = resolveFfmpegPath();
  let lastReported = -1;

  const res = await runBinary(ffmpegBin, ['-progress', 'pipe:1', '-nostats', ...args], {
    cwd: options?.cwd,
    onStdoutLine: (line) => {
      if (!options?.onProgress || durationSeconds <= 0) return;
      if (line.startsWith('out_time_us=')) {
        const us = Number(line.slice('out_time_us='.length));
        if (Number.isFinite(us) && us >= 0) {
          const pct = Math.min(99, Math.max(0, Math.round(((us / 1_000_000) / durationSeconds) * 100)));
          if (pct !== lastReported) {
            lastReported = pct;
            options.onProgress(pct);
          }
        }
      } else if (line.startsWith('progress=end')) {
        options.onProgress(100);
      }
    },
  });

  if (res.code !== 0) {
    throw new Error(`FFmpeg render failed (code ${res.code}): ${res.stderr.slice(-800)}`);
  }
}

export async function renderClip(options: RenderClipOptions): Promise<void> {
  const {
    inputPath,
    outputCleanPath,
    outputSubtitledPath,
    subtitleAssPath,
    startTime,
    endTime,
    aspectRatio,
    resolution,
    hasAudio,
    onProgress,
  } = options;

  const clipDuration = endTime - startTime;
  if (clipDuration <= 0.1) {
    throw new Error('Clip duration must be greater than 0.1 seconds.');
  }

  const { width, height } = getTargetDimensions(aspectRatio, resolution);
  const vfClean = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,format=yuv420p`;

  // Hybrid seek: fast pre-seek before -i, frame-accurate trim after -i
  const preSeek = Math.max(0, startTime - 3);
  const postSeek = startTime - preSeek;

  const cleanArgs: string[] = ['-y'];
  if (preSeek > 0) {
    cleanArgs.push('-ss', preSeek.toFixed(3));
  }
  cleanArgs.push(
    '-i',
    inputPath,
    '-ss',
    postSeek.toFixed(3),
    '-t',
    clipDuration.toFixed(3),
    '-vf',
    vfClean,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
  );

  if (hasAudio) {
    cleanArgs.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000');
  } else {
    cleanArgs.push('-an');
  }
  cleanArgs.push('-movflags', '+faststart', outputCleanPath);

  const hasSubtitledPass = Boolean(outputSubtitledPath && subtitleAssPath && fs.existsSync(subtitleAssPath));

  await runFfmpegWithProgress(cleanArgs, clipDuration, {
    onProgress: (pct) => {
      if (onProgress) {
        onProgress(hasSubtitledPass ? Math.round(pct * 0.6) : pct);
      }
    },
  });

  if (hasSubtitledPass && outputSubtitledPath && subtitleAssPath) {
    const assDir = path.dirname(subtitleAssPath);
    const assFile = path.basename(subtitleAssPath);
    // Relative path with cwd=assDir avoids Windows drive-letter colon escaping in libass
    const subArgs = [
      '-y',
      '-i',
      outputCleanPath,
      '-vf',
      `ass=${assFile}`,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'copy',
      '-movflags',
      '+faststart',
      outputSubtitledPath,
    ];

    await runFfmpegWithProgress(subArgs, clipDuration, {
      cwd: assDir,
      onProgress: (pct) => {
        if (onProgress) {
          onProgress(60 + Math.round(pct * 0.35));
        }
      },
    });
  }

  if (onProgress) onProgress(100);
}

export async function detectSceneChanges(inputPath: string): Promise<number[]> {
  const ffmpegBin = resolveFfmpegPath();
  const res = await runBinary(ffmpegBin, [
    '-i',
    inputPath,
    '-vf',
    "select='gt(scene,0.3)',showinfo",
    '-f',
    'null',
    '-',
  ]);
  const times: number[] = [0];
  for (const line of (res.stderr + res.stdout).split(/\r?\n/)) {
    const m = /pts_time:\s*([0-9.]+)/.exec(line);
    if (m) {
      const t = Number(m[1]);
      if (Number.isFinite(t) && t > 0) times.push(t);
    }
  }
  return Array.from(new Set(times)).sort((a, b) => a - b);
}
