import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getEnv } from '../config/env.js';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']);
const ALLOWED_MIME_PREFIXES = ['video/'];

export class UrlImportError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_URL'
      | 'BLOCKED_HOST'
      | 'ACCESS_RESTRICTED'
      | 'UNSUPPORTED_SOURCE'
      | 'FILE_TOO_LARGE'
      | 'DOWNLOAD_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'UrlImportError';
  }
}

export function isPrivateOrReservedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) return true;
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
    if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
      return true;
    }
    if (normalized.startsWith('::ffff:')) {
      const v4 = normalized.slice('::ffff:'.length);
      return isPrivateOrReservedIp(v4);
    }
    return false;
  }

  return true;
}

export async function validatePublicVideoUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new UrlImportError('INVALID_URL', 'Please enter a valid http:// or https:// video URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UrlImportError('INVALID_URL', 'Only HTTP and HTTPS video URLs are supported.');
  }

  if (parsed.username || parsed.password) {
    throw new UrlImportError(
      'ACCESS_RESTRICTED',
      'Authenticated URLs containing credentials are not supported.',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new UrlImportError('BLOCKED_HOST', 'Local or internal network URLs are not allowed.');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new UrlImportError('BLOCKED_HOST', 'Private or reserved IP addresses are not allowed.');
    }
    return parsed;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    throw new UrlImportError('DOWNLOAD_FAILED', `Could not resolve hostname: ${host}`);
  }

  if (addresses.length === 0 || addresses.some((a) => isPrivateOrReservedIp(a.address))) {
    throw new UrlImportError('BLOCKED_HOST', 'Target hostname resolves to a private or reserved network.');
  }

  return parsed;
}

function guessExtension(url: URL, contentType: string | null): string {
  const ext = path.extname(url.pathname).toLowerCase();
  if (VIDEO_EXTENSIONS.has(ext)) return ext;
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('quicktime')) return '.mov';
  if (ct.includes('webm')) return '.webm';
  if (ct.includes('matroska')) return '.mkv';
  return '.mp4';
}

function isVideoContentType(contentType: string | null, url: URL): boolean {
  const ct = (contentType || '').split(';')[0]?.trim().toLowerCase() || '';
  if (ALLOWED_MIME_PREFIXES.some((prefix) => ct.startsWith(prefix))) {
    return true;
  }
  const ext = path.extname(url.pathname).toLowerCase();
  if ((ct === '' || ct === 'application/octet-stream' || ct === 'binary/octet-stream') && VIDEO_EXTENSIONS.has(ext)) {
    return true;
  }
  return false;
}

async function fetchWithSafeRedirects(startUrl: URL, maxRedirects = 5): Promise<{ response: Response; finalUrl: URL }> {
  let currentUrl = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'ClipStudioBot/1.0 (+public-video-ingest)',
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel();
      if (!location) {
        throw new UrlImportError('DOWNLOAD_FAILED', `Redirect response (${res.status}) missing Location header.`);
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = await validatePublicVideoUrl(nextUrl.toString());
      continue;
    }

    return { response: res, finalUrl: currentUrl };
  }

  throw new UrlImportError('DOWNLOAD_FAILED', 'Too many redirects while fetching video URL.');
}

async function downloadWithYtdlp(url: string, destDir: string, maxBytes: number): Promise<{ filePath: string; title: string; mimeType: string; sizeBytes: number }> {
  const env = getEnv();
  const ytdlp = env.ytdlpPath;

  const probe = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
    const child = spawn(ytdlp, ['--no-playlist', '--no-warnings', '-j', url], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => resolve({ stdout, stderr, code: code ?? 1 }));
  });

  if (probe.code !== 0) {
    const msg = probe.stderr.toLowerCase();
    if (msg.includes('drm') || msg.includes('protected') || msg.includes('private') || msg.includes('sign in') || msg.includes('members-only') || msg.includes('cookies')) {
      throw new UrlImportError(
        'ACCESS_RESTRICTED',
        'This video source requires authentication, is DRM-protected, or restricts automated access.',
      );
    }
    throw new UrlImportError('UNSUPPORTED_SOURCE', `URL could not be imported: ${probe.stderr.trim().slice(0, 240)}`);
  }

  let metadata: { title?: string; has_drm?: boolean } = {};
  try {
    metadata = JSON.parse(probe.stdout.split(/\r?\n/)[0] || '{}') as { title?: string; has_drm?: boolean };
  } catch {
    // ignore JSON parse issues
  }

  if (metadata.has_drm) {
    throw new UrlImportError('ACCESS_RESTRICTED', 'DRM-protected videos are not supported.');
  }

  const outTemplate = path.join(destDir, 'source.%(ext)s');
  const dl = await new Promise<{ stderr: string; code: number }>((resolve, reject) => {
    const child = spawn(
      ytdlp,
      [
        '--no-playlist',
        '--no-warnings',
        '--max-filesize',
        String(maxBytes),
        '-f',
        'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
        '--merge-output-format',
        'mp4',
        '-o',
        outTemplate,
        url,
      ],
      { windowsHide: true },
    );
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => resolve({ stderr, code: code ?? 1 }));
  });

  if (dl.code !== 0) {
    throw new UrlImportError('DOWNLOAD_FAILED', `yt-dlp failed: ${dl.stderr.trim().slice(0, 240)}`);
  }

  const files = fs.readdirSync(destDir).filter((f) => f.startsWith('source.'));
  if (files.length === 0) {
    throw new UrlImportError('DOWNLOAD_FAILED', 'yt-dlp did not produce an output video file.');
  }

  const filePath = path.join(destDir, files[0]!);
  const sizeBytes = fs.statSync(filePath).size;
  return {
    filePath,
    title: metadata.title?.trim() || 'Imported Video',
    mimeType: 'video/mp4',
    sizeBytes,
  };
}

export async function downloadVideoFromUrl(
  rawUrl: string,
  destDir: string,
  onProgress?: (downloadedBytes: number, totalBytes: number | null) => void,
): Promise<{ filePath: string; mimeType: string; sizeBytes: number; title: string }> {
  const env = getEnv();
  const validatedUrl = await validatePublicVideoUrl(rawUrl);
  fs.mkdirSync(destDir, { recursive: true });

  const { response, finalUrl } = await fetchWithSafeRedirects(validatedUrl);

  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new UrlImportError(
      'ACCESS_RESTRICTED',
      `Source denied access (HTTP ${response.status}). Private or restricted videos cannot be processed.`,
    );
  }

  if (!response.ok) {
    await response.body?.cancel();
    throw new UrlImportError(
      'DOWNLOAD_FAILED',
      `Failed to fetch URL (HTTP ${response.status} ${response.statusText}).`,
    );
  }

  const contentType = response.headers.get('content-type');
  if (!isVideoContentType(contentType, finalUrl)) {
    await response.body?.cancel();
    if (env.enableYtdlp) {
      return downloadWithYtdlp(validatedUrl.toString(), destDir, env.maxUploadBytes);
    }
    throw new UrlImportError(
      'UNSUPPORTED_SOURCE',
      `URL returned "${contentType || 'unknown content'}" instead of a direct video file (.mp4, .mov, .webm, .mkv). Paste a direct accessible video URL or upload the video file directly.`,
    );
  }

  const lengthHeader = response.headers.get('content-length');
  const totalBytes = lengthHeader ? Number.parseInt(lengthHeader, 10) : null;
  if (totalBytes && Number.isFinite(totalBytes) && totalBytes > env.maxUploadBytes) {
    await response.body?.cancel();
    throw new UrlImportError(
      'FILE_TOO_LARGE',
      `Remote video (${Math.round(totalBytes / 1024 / 1024)} MB) exceeds the ${Math.round(env.maxUploadBytes / 1024 / 1024)} MB limit.`,
    );
  }

  if (!response.body) {
    throw new UrlImportError('DOWNLOAD_FAILED', 'Remote server returned an empty response body.');
  }

  const ext = guessExtension(finalUrl, contentType);
  const destPath = path.join(destDir, `source${ext}`);

  let downloaded = 0;
  const nodeReadable = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
  nodeReadable.on('data', (chunk: Buffer) => {
    downloaded += chunk.length;
    if (downloaded > env.maxUploadBytes) {
      nodeReadable.destroy(
        new UrlImportError(
          'FILE_TOO_LARGE',
          `Remote video exceeded maximum allowed size (${Math.round(env.maxUploadBytes / 1024 / 1024)} MB).`,
        ),
      );
      return;
    }
    if (onProgress) {
      onProgress(downloaded, totalBytes && Number.isFinite(totalBytes) ? totalBytes : null);
    }
  });

  await pipeline(nodeReadable, fs.createWriteStream(destPath));

  const sizeBytes = fs.statSync(destPath).size;
  const baseName = path.basename(finalUrl.pathname, path.extname(finalUrl.pathname));
  return {
    filePath: destPath,
    mimeType: contentType?.split(';')[0]?.trim() || 'video/mp4',
    sizeBytes,
    title: decodeURIComponent(baseName || 'Imported Video').slice(0, 120) || 'Imported Video',
  };
}
