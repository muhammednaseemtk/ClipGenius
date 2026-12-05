import type {
  AspectRatio,
  ClipItem,
  ExportResolution,
  HealthResponse,
  LocalPreferences,
  SubtitleCue,
  VideoJobItem,
} from '../types/api';

const API_BASE = ((import.meta.env.VITE_API_URL as string | undefined) || '').replace(/\/$/, '');
const PREFS_KEY = 'clip-studio-prefs-v1';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly missing?: string[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function resolveApiUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_BASE}${path}`;
}

export function saveJobToken(jobId: string, token: string): void {
  try {
    sessionStorage.setItem(`clip_job_token_${jobId}`, token);
    localStorage.setItem(`clip_job_token_${jobId}`, token);
  } catch {
    // ignore storage errors
  }
}

export function getJobToken(jobId: string): string | null {
  try {
    return (
      sessionStorage.getItem(`clip_job_token_${jobId}`) ||
      localStorage.getItem(`clip_job_token_${jobId}`)
    );
  } catch {
    return null;
  }
}

export function clearJobToken(jobId: string): void {
  try {
    sessionStorage.removeItem(`clip_job_token_${jobId}`);
    localStorage.removeItem(`clip_job_token_${jobId}`);
  } catch {
    // ignore
  }
}

export function getLocalPreferences(): LocalPreferences {
  const defaults: LocalPreferences = {
    default_aspect_ratio: '9:16',
    default_resolution: '1080p',
    default_captions_enabled: true,
  };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<LocalPreferences>;
    return {
      default_aspect_ratio:
        parsed.default_aspect_ratio === '16:9' || parsed.default_aspect_ratio === '1:1'
          ? parsed.default_aspect_ratio
          : '9:16',
      default_resolution: parsed.default_resolution === '720p' ? '720p' : '1080p',
      default_captions_enabled:
        typeof parsed.default_captions_enabled === 'boolean'
          ? parsed.default_captions_enabled
          : true,
    };
  } catch {
    return defaults;
  }
}

export function saveLocalPreferences(prefs: LocalPreferences): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

async function apiFetch<T>(path: string, init: RequestInit = {}, jobToken?: string | null): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Type') && init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (jobToken) {
    headers.set('X-Job-Token', jobToken);
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
  });

  if (!res.ok) {
    let payload: { error?: { code?: string; message?: string; missing?: string[] } } = {};
    try {
      payload = (await res.json()) as typeof payload;
    } catch {
      // ignore non-JSON
    }
    throw new ApiError(
      res.status,
      payload.error?.code || 'REQUEST_FAILED',
      payload.error?.message || `Request failed with status ${res.status}`,
      payload.error?.missing,
    );
  }

  return (await res.json()) as T;
}

export async function fetchHealth(): Promise<HealthResponse> {
  return apiFetch<HealthResponse>('/api/health');
}

export function uploadVideoAndAnalyse(
  file: File,
  options: { title?: string; prefs?: LocalPreferences },
  onProgress: (percent: number) => void,
): Promise<{ job: VideoJobItem; accessToken: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE}/api/jobs/upload`);

    const prefs = options.prefs || getLocalPreferences();
    const formData = new FormData();
    if (options.title?.trim()) {
      formData.append('title', options.title.trim());
    }
    formData.append('default_aspect_ratio', prefs.default_aspect_ratio);
    formData.append('default_resolution', prefs.default_resolution);
    formData.append('default_captions_enabled', String(prefs.default_captions_enabled));
    formData.append('video', file);

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        onProgress(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText || '{}') as {
          job?: VideoJobItem;
          accessToken?: string;
          error?: { code?: string; message?: string; missing?: string[] };
        };
        if (xhr.status >= 200 && xhr.status < 300 && parsed.job && parsed.accessToken) {
          saveJobToken(parsed.job.id, parsed.accessToken);
          onProgress(100);
          resolve({ job: parsed.job, accessToken: parsed.accessToken });
          return;
        }
        reject(
          new ApiError(
            xhr.status,
            parsed.error?.code || 'UPLOAD_FAILED',
            parsed.error?.message || `Upload failed (${xhr.status})`,
            parsed.error?.missing,
          ),
        );
      } catch {
        reject(new ApiError(xhr.status, 'UPLOAD_FAILED', `Upload failed (${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error('Network error while uploading video file.'));
    xhr.send(formData);
  });
}

export async function createJobFromUrl(
  url: string,
  title?: string,
): Promise<{ job: VideoJobItem; accessToken: string }> {
  const prefs = getLocalPreferences();
  const res = await apiFetch<{ job: VideoJobItem; accessToken: string }>('/api/jobs/from-url', {
    method: 'POST',
    body: JSON.stringify({
      url,
      title,
      default_aspect_ratio: prefs.default_aspect_ratio,
      default_resolution: prefs.default_resolution,
      default_captions_enabled: prefs.default_captions_enabled,
    }),
  });
  saveJobToken(res.job.id, res.accessToken);
  return res;
}

export async function getJobDetail(jobId: string): Promise<VideoJobItem> {
  const token = getJobToken(jobId);
  if (!token) {
    throw new ApiError(404, 'MISSING_TOKEN', 'Session access token not found for this browser.');
  }
  const res = await apiFetch<{ job: VideoJobItem }>(`/api/jobs/${encodeURIComponent(jobId)}`, {}, token);
  return res.job;
}

export async function retryJobAnalysis(jobId: string): Promise<VideoJobItem> {
  const token = getJobToken(jobId);
  const res = await apiFetch<{ job: VideoJobItem }>(
    `/api/jobs/${encodeURIComponent(jobId)}/retry`,
    { method: 'POST' },
    token,
  );
  return res.job;
}

export async function deleteJobWorkspace(jobId: string): Promise<void> {
  const token = getJobToken(jobId);
  await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }, token);
  clearJobToken(jobId);
}

export async function updateClip(
  jobId: string,
  clipId: string,
  patch: {
    title?: string;
    start_time?: number;
    end_time?: number;
    aspect_ratio?: AspectRatio;
    resolution?: ExportResolution;
    captions_enabled?: boolean;
    subtitles?: SubtitleCue[];
    syncSubtitles?: boolean;
  },
): Promise<ClipItem> {
  const token = getJobToken(jobId);
  const data = await apiFetch<{ clip: ClipItem }>(
    `/api/jobs/${encodeURIComponent(jobId)}/clips/${encodeURIComponent(clipId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
    token,
  );
  return data.clip;
}

export async function renderSingleClip(jobId: string, clipId: string): Promise<ClipItem> {
  const token = getJobToken(jobId);
  const data = await apiFetch<{ clip: ClipItem }>(
    `/api/jobs/${encodeURIComponent(jobId)}/clips/${encodeURIComponent(clipId)}/render`,
    { method: 'POST' },
    token,
  );
  return data.clip;
}

export async function renderBatchClips(
  jobId: string,
  params: {
    clipIds: string[];
    aspect_ratio?: AspectRatio;
    resolution?: ExportResolution;
    captions_enabled?: boolean;
  },
): Promise<ClipItem[]> {
  const token = getJobToken(jobId);
  const data = await apiFetch<{ clips: ClipItem[] }>(
    `/api/jobs/${encodeURIComponent(jobId)}/clips/render-batch`,
    { method: 'POST', body: JSON.stringify(params) },
    token,
  );
  return data.clips;
}

export function triggerSingleClipDownload(
  jobId: string,
  clipId: string,
  variant: 'subtitled' | 'clean' | 'srt',
  cleanup = false,
): void {
  const token = getJobToken(jobId);
  if (!token) {
    throw new Error('Session token unavailable.');
  }
  const url = resolveApiUrl(
    `/api/jobs/${encodeURIComponent(jobId)}/clips/${encodeURIComponent(clipId)}/download?variant=${variant}&token=${encodeURIComponent(token)}${cleanup ? '&cleanup=true' : ''}`,
  )!;
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function downloadClipBundle(
  jobId: string,
  clipIds: string[],
  variant: 'subtitled' | 'clean',
  cleanup = false,
): Promise<void> {
  const token = getJobToken(jobId);
  const res = await fetch(`${API_BASE}/api/jobs/${encodeURIComponent(jobId)}/download-bundle`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'X-Job-Token': token } : {}),
    },
    body: JSON.stringify({ clipIds, variant, cleanup }),
  });

  if (!res.ok) {
    let payload: { error?: { code?: string; message?: string } } = {};
    try {
      payload = (await res.json()) as typeof payload;
    } catch {
      // ignore
    }
    throw new ApiError(
      res.status,
      payload.error?.code || 'BUNDLE_FAILED',
      payload.error?.message || `Download failed (${res.status})`,
    );
  }

  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = `clips-${variant}.zip`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
}
