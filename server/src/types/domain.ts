export type ProjectSourceType = 'upload' | 'url';

export type ProjectStatus =
  | 'pending_upload'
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
export type ClipCategory =
  | 'hook'
  | 'conversation'
  | 'funny'
  | 'emotional'
  | 'surprising'
  | 'reaction'
  | 'insight';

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
  /** Seconds relative to clip start (0 .. clipDuration) */
  start: number;
  /** Seconds relative to clip start (0 .. clipDuration) */
  end: number;
  text: string;
}

export interface ProjectRecord {
  id: string;
  user_id: string;
  title: string;
  source_type: ProjectSourceType;
  source_url: string | null;
  storage_path: string | null;
  original_filename: string | null;
  mime_type: string | null;
  file_size_bytes: number | null;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  has_audio: boolean;
  thumbnail_path: string | null;
  status: ProjectStatus;
  progress: number;
  status_message: string | null;
  error_message: string | null;
  analysis_job_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface TranscriptRecord {
  id: string;
  project_id: string;
  user_id: string;
  language: string | null;
  provider: string;
  full_text: string;
  segments: TranscriptSegment[];
  created_at: string;
}

export interface ClipRecord {
  id: string;
  project_id: string;
  user_id: string;
  title: string;
  description: string;
  hook_explanation: string;
  category: ClipCategory | string;
  score: number;
  start_time: number;
  end_time: number;
  aspect_ratio: AspectRatio;
  resolution: ExportResolution;
  captions_enabled: boolean;
  subtitles: SubtitleCue[];
  thumbnail_path: string | null;
  status: ClipStatus;
  render_progress: number;
  render_job_id: string | null;
  render_error: string | null;
  output_path_subtitled: string | null;
  output_path_clean: string | null;
  output_srt_path: string | null;
  output_size_bytes: number | null;
  rendered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserSettingsRecord {
  user_id: string;
  default_aspect_ratio: AspectRatio;
  default_resolution: ExportResolution;
  default_captions_enabled: boolean;
  theme: 'light' | 'dark';
  updated_at: string;
}

export interface VideoProbeInfo {
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  formatName: string | null;
  sizeBytes: number;
}
