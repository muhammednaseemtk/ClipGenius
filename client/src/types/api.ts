export type JobSourceType = 'upload' | 'url';

export type JobStatus =
  | 'queued'
  | 'downloading'
  | 'probing'
  | 'extracting_audio'
  | 'transcribing'
  | 'analyzing'
  | 'ready'
  | 'failed';

export type AspectRatio = '9:16' | '16:9' | '1:1';
export type ExportResolution = '1080p' | '720p';
export type ClipStatus = 'detected' | 'queued' | 'rendering' | 'ready' | 'failed';

export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

export interface TranscriptSegment {
  id: string;
  start: number;
  end: number;
  text: string;
  words?: TranscriptWord[];
}

export interface SubtitleCue {
  id: string;
  start: number;
  end: number;
  text: string;
}

export interface TranscriptData {
  language: string | null;
  provider: string;
  fullText: string;
  segments: TranscriptSegment[];
}

export interface ClipItem {
  id: string;
  title: string;
  description: string;
  hook_explanation: string;
  category: string;
  score: number;
  start_time: number;
  end_time: number;
  aspect_ratio: AspectRatio;
  resolution: ExportResolution;
  captions_enabled: boolean;
  subtitles: SubtitleCue[];
  thumbnail_url?: string | null;
  subtitled_video_url?: string | null;
  clean_video_url?: string | null;
  srt_url?: string | null;
  status: ClipStatus;
  render_progress: number;
  render_error: string | null;
  output_clean_filename: string | null;
  output_subtitled_filename: string | null;
  output_srt_filename: string | null;
  output_size_bytes: number | null;
  rendered_at: string | null;
}

export interface VideoJobItem {
  id: string;
  title: string;
  source_type: JobSourceType;
  source_url: string | null;
  original_filename: string | null;
  mime_type: string | null;
  file_size_bytes: number | null;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  has_audio: boolean;
  status: JobStatus;
  progress: number;
  status_message: string | null;
  error_message: string | null;
  default_aspect_ratio: AspectRatio;
  default_resolution: ExportResolution;
  default_captions_enabled: boolean;
  source_video_url: string | null;
  thumbnail_url: string | null;
  transcript: TranscriptData | null;
  clips: ClipItem[];
  created_at: number;
  updated_at: number;
  expires_at: number;
}

export interface LocalPreferences {
  default_aspect_ratio: AspectRatio;
  default_resolution: ExportResolution;
  default_captions_enabled: boolean;
}

export interface HealthResponse {
  ok: boolean;
  services: {
    ai: { provider: string; configured: boolean; missing: string[] };
    ffmpeg: {
      ffmpegAvailable: boolean;
      ffprobeAvailable: boolean;
      hasLibass: boolean;
      hasLibx264: boolean;
      version: string | null;
    };
    queue: {
      analysis: { running: number; queued: number };
      render: { running: number; queued: number };
    };
  };
  limits: {
    maxUploadBytes: number;
    maxVideoDurationSeconds: number;
    jobTtlMs: number;
    postDownloadTtlMs: number;
    ytdlpEnabled: boolean;
  };
}
