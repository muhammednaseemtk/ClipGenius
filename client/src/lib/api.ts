import { getSupabaseClient } from './supabase';
import type {
  AspectRatio,
  ClipItem,
  ExportResolution,
  HealthResponse,
  ProjectItem,
  SubtitleCue,
  TranscriptItem,
  UserSettings,
} from '../types/api';

const API_BASE = ((import.meta.env.VITE_API_URL as string | undefined) || '').replace(/\/$/, '');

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

async function getAccessToken(): Promise<string> {
  const sb = getSupabaseClient();
  if (!sb) {
    throw new ApiError(503, 'MISSING_SUPABASE_CLIENT', 'Supabase frontend environment variables are not configured.');
  }
  const { data } = await sb.auth.getSession();
  const token = data.session?.access_token;
  if (!token) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Please sign in to continue.');
  }
  return token;
}

async function apiFetch<T>(path: string, init: RequestInit = {}, auth = true): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Type') && init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (auth) {
    const token = await getAccessToken();
    headers.set('Authorization', `Bearer ${token}`);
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
      // ignore non-JSON body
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
  return apiFetch<HealthResponse>('/api/health', {}, false);
}

export async function listProjects(): Promise<ProjectItem[]> {
  const data = await apiFetch<{ projects: ProjectItem[] }>('/api/projects');
  return data.projects;
}

export async function listGeneratedClips(): Promise<ClipItem[]> {
  const data = await apiFetch<{ clips: ClipItem[] }>('/api/clips');
  return data.clips;
}

export async function getProjectDetail(projectId: string): Promise<{
  project: ProjectItem;
  transcript: TranscriptItem | null;
  clips: ClipItem[];
}> {
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}`);
}

export async function deleteProject(projectId: string): Promise<void> {
  await apiFetch(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
}

export async function initVideoUpload(params: {
  filename: string;
  contentType: string;
  sizeBytes: number;
  title?: string;
}): Promise<{
  project: ProjectItem;
  upload: { signedUrl: string; token: string; path: string };
}> {
  return apiFetch('/api/projects/upload-init', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export function uploadFileWithProgress(
  signedUrl: string,
  file: File,
  onProgress: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', signedUrl);
    xhr.setRequestHeader('Content-Type', file.type || 'video/mp4');
    xhr.setRequestHeader('x-upsert', 'true');

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        onProgress(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve();
      } else {
        reject(new Error(`Storage upload failed (HTTP ${xhr.status}): ${xhr.responseText || xhr.statusText}`));
      }
    };

    xhr.onerror = () => reject(new Error('Network error while uploading video file.'));
    xhr.send(file);
  });
}

export async function startProjectAnalysis(projectId: string): Promise<{ project: ProjectItem }> {
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/analyze`, {
    method: 'POST',
  });
}

export async function createProjectFromUrl(url: string, title?: string): Promise<{ project: ProjectItem }> {
  return apiFetch('/api/projects/from-url', {
    method: 'POST',
    body: JSON.stringify({ url, title }),
  });
}

export async function updateClip(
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
  const data = await apiFetch<{ clip: ClipItem }>(`/api/clips/${encodeURIComponent(clipId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return data.clip;
}

export async function renderSingleClip(clipId: string): Promise<ClipItem> {
  const data = await apiFetch<{ clip: ClipItem }>(`/api/clips/${encodeURIComponent(clipId)}/render`, {
    method: 'POST',
  });
  return data.clip;
}

export async function renderBatchClips(params: {
  clipIds: string[];
  aspect_ratio?: AspectRatio;
  resolution?: ExportResolution;
  captions_enabled?: boolean;
}): Promise<ClipItem[]> {
  const data = await apiFetch<{ clips: ClipItem[] }>('/api/clips/render-batch', {
    method: 'POST',
    body: JSON.stringify(params),
  });
  return data.clips;
}

export async function downloadSingleClip(
  clipId: string,
  variant: 'subtitled' | 'clean' | 'srt',
): Promise<void> {
  const info = await apiFetch<{ url: string; filename: string }>(
    `/api/clips/${encodeURIComponent(clipId)}/download?variant=${variant}&mode=json`,
  );
  const link = document.createElement('a');
  link.href = info.url;
  link.download = info.filename;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function downloadClipBundle(
  clipIds: string[],
  variant: 'subtitled' | 'clean',
): Promise<void> {
  const token = await getAccessToken();
  const res = await fetch(`${API_BASE}/api/clips/download-bundle`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ clipIds, variant }),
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

export async function fetchUserSettings(): Promise<UserSettings> {
  const data = await apiFetch<{ settings: UserSettings }>('/api/settings');
  return data.settings;
}

export async function saveUserSettings(patch: Partial<Omit<UserSettings, 'user_id'>>): Promise<UserSettings> {
  const data = await apiFetch<{ settings: UserSettings }>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return data.settings;
}
