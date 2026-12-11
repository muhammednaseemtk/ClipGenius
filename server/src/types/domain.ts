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
export type ClipCategory =
  | 'hook'
  | 'conversation'
  | 'funny'
  | 'emotional'
  | 'surprising'
  | 'reaction'
  | 'insight';

export type ClipDurationPreset = 'auto' | '15' | '30' | '45' | '60' | 'custom';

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

export interface TranscriptData {
  language: string | null;
  provider: string;
  fullText: string;
  segments: TranscriptSegment[];
}

export interface ClipItemRecord {
  id: string;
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
  thumbnail_filename: string | null;
  status: ClipStatus;
  render_progress: number;
  render_error: string | null;
  output_clean_filename: string | null;
  output_subtitled_filename: string | null;
  output_srt_filename: string | null;
  output_size_bytes: number | null;
  rendered_at: string | null;
}

export interface VideoJobRecord {
  id: string;
  access_token: string;
  title: string;
  source_type: JobSourceType;
  source_url: string | null;
  source_filename: string | null;
  original_filename: string | null;
  mime_type: string | null;
  file_size_bytes: number | null;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  has_audio: boolean;
  thumbnail_filename: string | null;
  status: JobStatus;
  progress: number;
  status_message: string | null;
  error_message: string | null;
  default_aspect_ratio: AspectRatio;
  default_resolution: ExportResolution;
  default_captions_enabled: boolean;
  clip_duration_preset: ClipDurationPreset;
  custom_duration_seconds: number | null;
  auto_render: boolean;
  transcript: TranscriptData | null;
  clips: ClipItemRecord[];
  created_at: number;
  updated_at: number;
  last_accessed_at: number;
  last_downloaded_at: number | null;
  expires_at: number;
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
