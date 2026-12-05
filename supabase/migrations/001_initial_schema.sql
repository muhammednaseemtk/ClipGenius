-- ============================================================================
-- Clip Studio Initial Database Schema & Storage Configuration
-- Target: PostgreSQL 15+ / Supabase
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Helper Trigger Function for updated_at
-- ----------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. Projects Table
-- ----------------------------------------------------------------------------
create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (char_length(trim(title)) > 0 and char_length(title) <= 200),
  source_type text not null check (source_type in ('upload', 'url')),
  source_url text,
  storage_path text,
  original_filename text,
  mime_type text,
  file_size_bytes bigint check (file_size_bytes is null or file_size_bytes >= 0),
  duration_seconds double precision check (duration_seconds is null or duration_seconds > 0),
  width integer check (width is null or width > 0),
  height integer check (height is null or height > 0),
  fps double precision check (fps is null or fps > 0),
  has_audio boolean not null default true,
  thumbnail_path text,
  status text not null default 'pending_upload' check (
    status in (
      'pending_upload',
      'queued',
      'downloading',
      'probing',
      'extracting_audio',
      'transcribing',
      'analyzing',
      'ready',
      'failed'
    )
  ),
  progress integer not null default 0 check (progress >= 0 and progress <= 100),
  status_message text,
  error_message text,
  analysis_job_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_projects_user_created
  on public.projects (user_id, created_at desc);

create index if not exists idx_projects_status
  on public.projects (status);

drop trigger if exists trg_projects_updated_at on public.projects;
create trigger trg_projects_updated_at
  before update on public.projects
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. Transcripts Table
-- ----------------------------------------------------------------------------
create table if not exists public.transcripts (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null unique references public.projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  language text,
  provider text not null,
  full_text text not null,
  segments jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_transcripts_project
  on public.transcripts (project_id);

create index if not exists idx_transcripts_user
  on public.transcripts (user_id);

-- ----------------------------------------------------------------------------
-- 4. Clips Table
-- ----------------------------------------------------------------------------
create table if not exists public.clips (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (char_length(trim(title)) > 0 and char_length(title) <= 200),
  description text not null default '',
  hook_explanation text not null default '',
  category text not null default 'hook',
  score integer not null check (score >= 0 and score <= 100),
  start_time double precision not null check (start_time >= 0),
  end_time double precision not null check (end_time > start_time),
  aspect_ratio text not null default '9:16' check (aspect_ratio in ('9:16', '16:9', '1:1')),
  resolution text not null default '1080p' check (resolution in ('1080p', '720p')),
  captions_enabled boolean not null default true,
  subtitles jsonb not null default '[]'::jsonb,
  thumbnail_path text,
  status text not null default 'detected' check (
    status in ('detected', 'queued', 'rendering', 'ready', 'failed')
  ),
  render_progress integer not null default 0 check (render_progress >= 0 and render_progress <= 100),
  render_job_id text,
  render_error text,
  output_path_subtitled text,
  output_path_clean text,
  output_srt_path text,
  output_size_bytes bigint check (output_size_bytes is null or output_size_bytes >= 0),
  rendered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_clips_project_score
  on public.clips (project_id, score desc);

create index if not exists idx_clips_user_rendered
  on public.clips (user_id, rendered_at desc nulls last);

drop trigger if exists trg_clips_updated_at on public.clips;
create trigger trg_clips_updated_at
  before update on public.clips
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 5. User Settings Table
-- ----------------------------------------------------------------------------
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  default_aspect_ratio text not null default '9:16' check (default_aspect_ratio in ('9:16', '16:9', '1:1')),
  default_resolution text not null default '1080p' check (default_resolution in ('1080p', '720p')),
  default_captions_enabled boolean not null default true,
  theme text not null default 'light' check (theme in ('light', 'dark')),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_user_settings_updated_at on public.user_settings;
create trigger trg_user_settings_updated_at
  before update on public.user_settings
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 6. Row Level Security (RLS)
-- ----------------------------------------------------------------------------
alter table public.projects enable row level security;
alter table public.transcripts enable row level security;
alter table public.clips enable row level security;
alter table public.user_settings enable row level security;

-- Projects policies
drop policy if exists "Users manage own projects" on public.projects;
create policy "Users manage own projects"
  on public.projects
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Transcripts policies
drop policy if exists "Users manage own transcripts" on public.transcripts;
create policy "Users manage own transcripts"
  on public.transcripts
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Clips policies
drop policy if exists "Users manage own clips" on public.clips;
create policy "Users manage own clips"
  on public.clips
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- User settings policies
drop policy if exists "Users manage own settings" on public.user_settings;
create policy "Users manage own settings"
  on public.user_settings
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 7. Supabase Storage Buckets & Policies
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('videos', 'videos', false, 2147483648, array['video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska', 'application/octet-stream']),
  ('clips', 'clips', false, 536870912, array['video/mp4', 'text/plain', 'application/x-subrip']),
  ('thumbnails', 'thumbnails', false, 10485760, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Storage RLS: users can only read/write/delete objects under <user_id>/...
drop policy if exists "Users access own videos objects" on storage.objects;
create policy "Users access own videos objects"
  on storage.objects
  for all
  to authenticated
  using (
    bucket_id in ('videos', 'clips', 'thumbnails')
    and (storage.foldername(name))[1] = auth.uid()::text
  )
  with check (
    bucket_id in ('videos', 'clips', 'thumbnails')
    and (storage.foldername(name))[1] = auth.uid()::text
  );
