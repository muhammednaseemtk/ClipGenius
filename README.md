# Clip Studio — AI Video-to-Clips Tool

Minimal, ephemeral video-to-clips tool with no accounts, no login, and no permanent storage.
Upload a video or paste a direct video URL, detect the strongest hooks with AI speech transcription + LLM analysis, preview/edit clips, render MP4s with FFmpeg, and download individual files or a ZIP archive. Temporary files are automatically cleaned up after download or expiry.

## Architecture

```text
client/ (React + TypeScript + Vite + Tailwind + shadcn/ui)
  ├── Upload Video (XHR multipart with progress) or Paste Video URL
  ├── Live analysis stages, transcript drawer, clip cards with AI scores & thumbnails
  ├── Minimal Simple Clip Editor (preview, trim, subtitles, aspect ratio, captions)
  └── Individual MP4 (with/without subtitles), SRT, and batch ZIP downloads

server/ (Node.js + Express + TypeScript)
  ├── src/api.ts                    -> Express server + automatic temp cleanup sweeper
  ├── src/routes/jobs.ts            -> Upload, URL import, edit, render, stream preview, MP4/ZIP download
  └── src/services/
      ├── workspaceStore.ts         -> Ephemeral local temp workspace store + active lease locking + TTL cleanup
      ├── taskQueue.ts              -> Bounded concurrent async queue with retries (no external Redis required)
      ├── ffmpeg.ts                 -> FFprobe inspection, audio extraction/chunking, thumbnail, crop/scale, ASS/SRT burn
      ├── ai.ts                     -> Real speech transcription + LLM timestamped hook detection (OpenAI / Gemini / Groq)
      └── urlImport.ts              -> SSRF-safe HTTP(S) direct video downloader & optional public yt-dlp support
```

## Required Configuration

Copy `.env.example` to `.env` at the repository root and set an AI provider key:

| Variable | Required | Purpose |
| --- | --- | --- |
| `AI_PROVIDER` | Yes | `openai` (default), `gemini`, or `groq` |
| `OPENAI_API_KEY` | If `AI_PROVIDER=openai` | Whisper speech transcription (`verbose_json` timestamps) + GPT hook detection |
| `GEMINI_API_KEY` | If `AI_PROVIDER=gemini` | Gemini multimodal audio transcription + hook detection (`gemini-3.5-flash-lite`) |
| `GROQ_API_KEY` | If `AI_PROVIDER=groq` | Groq Whisper transcription + Llama hook detection |
| `MAX_UPLOAD_BYTES` | Optional | Max upload/URL video size in bytes (default `524288000` = 500 MB) |
| `MAX_VIDEO_DURATION_SECONDS` | Optional | Max video length in seconds (default `3600` = 60 min) |
| `JOB_TTL_MS` | Optional | Max lifetime for temporary workspaces (default `3600000` = 60 min) |
| `POST_DOWNLOAD_TTL_MS` | Optional | Grace period before cleaning files after download (default `600000` = 10 min) |

## Development

```bash
npm install
npm run dev
```

Runs:
1. Express backend (`http://localhost:4000`)
2. Vite React frontend (`http://localhost:5173`)

## Verification

```bash
npm run typecheck
npm run test
npm run build
```
