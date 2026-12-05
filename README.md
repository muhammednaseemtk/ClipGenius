# Clip Studio — AI Video Clip Generator

Minimal, reliable full-stack application that turns long-form videos into short-form clips using real speech transcription, LLM hook detection, BullMQ/Redis background workers, Supabase Auth/Postgres/Storage, and FFmpeg/FFprobe.

## Architecture

```text
client/ (React + TypeScript + Vite + Tailwind + shadcn/ui)
  ├── Direct signed upload to Supabase Storage (`videos` bucket) or URL import
  ├── REST API calls & real-time Server-Sent Events / status polling
  ├── Detected clip list, timestamps, hook explanation, AI score
  ├── Minimal Simple Clip Editor (preview, trim, subtitles, aspect ratio, captions)
  └── Individual MP4 (with/without subtitles), SRT, and batch ZIP downloads

server/ (Node.js + Express + TypeScript)
  ├── src/api.ts        -> Express REST API + JWT auth + signed URLs + SSE progress + ZIP bundle
  ├── src/worker.ts     -> BullMQ background workers (`video-analysis`, `clip-render`)
  ├── src/services/
  │   ├── ffmpeg.ts     -> FFprobe inspection, audio extraction/chunking, thumbnail, crop/scale, ASS/SRT burn, -progress parser
  │   ├── ai.ts         -> Real speech transcription + LLM timestamped hook detection (OpenAI / Gemini / Groq)
  │   ├── urlImport.ts  -> SSRF-safe HTTP(S) direct video downloader & optional yt-dlp public URL check
  │   └── supabase.ts   -> Auth verification, Postgres queries, Storage signed URLs & cleanup
  └── src/queues/       -> BullMQ queue definitions & connection lifecycle

supabase/migrations/
  └── 001_initial_schema.sql -> Tables (`projects`, `transcripts`, `clips`, `user_settings`), RLS policies, Storage buckets
```

## Required APIs & Environment Variables

Copy `.env.example` to `.env` at the repository root and `client/.env.example` to `client/.env`.

| Variable | Required | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | Yes | Supabase project URL |
| `SUPABASE_ANON_KEY` | Yes | Supabase anon key (API auth verification + client login) |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Server-side DB & private Storage operations (never exposed to browser) |
| `REDIS_URL` | Yes | Redis connection string for BullMQ queues (`redis://127.0.0.1:6379`) |
| `AI_PROVIDER` | Yes | `openai` (default), `gemini`, or `groq` |
| `OPENAI_API_KEY` | If `AI_PROVIDER=openai` | Whisper speech transcription (`verbose_json` timestamps) + GPT hook detection |
| `GEMINI_API_KEY` | If `AI_PROVIDER=gemini` | Gemini multimodal audio transcription + hook detection |
| `GROQ_API_KEY` | If `AI_PROVIDER=groq` | Groq Whisper transcription + Llama hook detection |
| `FFMPEG_PATH` / `FFPROBE_PATH` | Optional | Auto-resolves bundled `ffmpeg-static` / `ffprobe-static` if omitted |
| `ENABLE_YTDLP` | Optional | Set `true` if `yt-dlp` is installed for public, non-DRM platform URLs |

## Database Setup

Run `supabase/migrations/001_initial_schema.sql` in your Supabase SQL Editor or via `supabase db push` to create:
- `public.projects`, `public.transcripts`, `public.clips`, `public.user_settings`
- Row Level Security (`RLS`) policies scoped strictly to `auth.uid() = user_id`
- Private Storage buckets: `videos`, `clips`, `thumbnails`

## Development

```bash
npm install
npm run dev
```

This runs:
1. Express API (`http://localhost:4000`)
2. BullMQ Worker (`video-analysis` + `clip-render`)
3. Vite React frontend (`http://localhost:5173`)

## Verification

```bash
npm run typecheck
npm run test
npm run build
```
