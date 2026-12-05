import fs from 'node:fs';
import OpenAI from 'openai';
import { z } from 'zod';
import { getEnv, getMissingConfiguration } from '../config/env.js';
import type {
  ClipCategory,
  TranscriptSegment,
  TranscriptWord,
} from '../types/domain.js';
import type { AudioChunk } from './ffmpeg.js';

export class AiConfigurationError extends Error {
  constructor(
    public readonly missing: string[],
    message: string,
  ) {
    super(message);
    this.name = 'AiConfigurationError';
  }
}

export interface TranscriptionResult {
  provider: string;
  language: string | null;
  fullText: string;
  segments: TranscriptSegment[];
}

export interface DetectedClipCandidate {
  title: string;
  start_time: number;
  end_time: number;
  description: string;
  hook_explanation: string;
  category: ClipCategory;
  score: number;
}

const rawClipSchema = z.object({
  title: z.string().min(1).max(180),
  start_time: z.number().nonnegative(),
  end_time: z.number().positive(),
  description: z.string().min(1).max(600),
  hook_explanation: z.string().min(1).max(600),
  category: z
    .enum(['hook', 'conversation', 'funny', 'emotional', 'surprising', 'reaction', 'insight'])
    .catch('hook'),
  score: z.number().min(0).max(100),
});

const rawHookResponseSchema = z.object({
  clips: z.array(rawClipSchema),
});

function ensureAiConfigured() {
  const cfg = getMissingConfiguration();
  if (!cfg.aiConfigured) {
    throw new AiConfigurationError(
      cfg.missingAi,
      `AI provider "${cfg.aiProvider}" is not configured. Missing environment variable(s): ${cfg.missingAi.join(', ')}.`,
    );
  }
}

interface VerboseWhisperResponse {
  language?: string;
  text?: string;
  segments?: Array<{
    id?: number;
    start: number;
    end: number;
    text: string;
  }>;
  words?: Array<{
    word: string;
    start: number;
    end: number;
  }>;
}

async function transcribeWithOpenAICompatible(
  client: OpenAI,
  model: string,
  providerLabel: string,
  chunks: AudioChunk[],
): Promise<TranscriptionResult> {
  const allSegments: TranscriptSegment[] = [];
  const fullTextParts: string[] = [];
  let detectedLanguage: string | null = null;
  let segCounter = 1;

  for (const chunk of chunks) {
    const response = (await client.audio.transcriptions.create({
      file: fs.createReadStream(chunk.filePath),
      model,
      response_format: 'verbose_json',
      timestamp_granularities: ['segment', 'word'],
    })) as unknown as VerboseWhisperResponse;

    if (!detectedLanguage && response.language) {
      detectedLanguage = response.language;
    }

    if (response.text?.trim()) {
      fullTextParts.push(response.text.trim());
    }

    const chunkWords: TranscriptWord[] = (response.words || []).map((w) => ({
      word: w.word,
      start: Number((w.start + chunk.startOffsetSeconds).toFixed(3)),
      end: Number((w.end + chunk.startOffsetSeconds).toFixed(3)),
    }));

    const segments = response.segments || [];
    if (segments.length > 0) {
      for (const seg of segments) {
        const start = Number((seg.start + chunk.startOffsetSeconds).toFixed(3));
        const end = Number((seg.end + chunk.startOffsetSeconds).toFixed(3));
        const text = seg.text.trim();
        if (!text || end <= start) continue;

        const segWords = chunkWords.filter(
          (w) => w.start >= start - 0.15 && w.end <= end + 0.15,
        );

        allSegments.push({
          id: `seg-${segCounter++}`,
          start,
          end,
          text,
          words: segWords.length > 0 ? segWords : undefined,
        });
      }
    } else if (response.text?.trim()) {
      allSegments.push({
        id: `seg-${segCounter++}`,
        start: chunk.startOffsetSeconds,
        end: Number((chunk.startOffsetSeconds + Math.max(1, chunk.durationSeconds)).toFixed(3)),
        text: response.text.trim(),
        words: chunkWords.length > 0 ? chunkWords : undefined,
      });
    }
  }

  return {
    provider: providerLabel,
    language: detectedLanguage,
    fullText: fullTextParts.join(' ').trim(),
    segments: allSegments,
  };
}

async function uploadFileToGemini(filePath: string, mimeType: string, apiKey: string): Promise<{ uri: string; name: string }> {
  const bytes = fs.readFileSync(filePath);
  const startRes = await fetch(
    `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(bytes.length),
        'X-Goog-Upload-Header-Content-Type': mimeType,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file: { display_name: 'audio_chunk.mp3' } }),
    },
  );

  if (!startRes.ok) {
    throw new Error(`Gemini file upload init failed (HTTP ${startRes.status}): ${await startRes.text()}`);
  }

  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('Gemini upload init did not return x-goog-upload-url.');
  }

  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(bytes.length),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: bytes,
  });

  if (!uploadRes.ok) {
    throw new Error(`Gemini file upload failed (HTTP ${uploadRes.status}): ${await uploadRes.text()}`);
  }

  const json = (await uploadRes.json()) as { file?: { uri?: string; name?: string; state?: string } };
  if (!json.file?.uri || !json.file?.name) {
    throw new Error('Gemini upload response missing file uri/name.');
  }

  return { uri: json.file.uri, name: json.file.name };
}

async function deleteGeminiFile(fileName: string, apiKey: string): Promise<void> {
  await fetch(
    `https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${encodeURIComponent(apiKey)}`,
    { method: 'DELETE' },
  ).catch(() => undefined);
}

const geminiTranscriptSchema = z.object({
  language: z.string().nullable().optional(),
  segments: z.array(
    z.object({
      start: z.number().nonnegative(),
      end: z.number().positive(),
      text: z.string(),
    }),
  ),
});

async function transcribeWithGemini(chunks: AudioChunk[]): Promise<TranscriptionResult> {
  const env = getEnv();
  const apiKey = env.geminiApiKey;
  const allSegments: TranscriptSegment[] = [];
  const fullTextParts: string[] = [];
  let language: string | null = null;
  let segCounter = 1;

  for (const chunk of chunks) {
    const uploaded = await uploadFileToGemini(chunk.filePath, 'audio/mpeg', apiKey);
    try {
      const prompt = `Transcribe all spoken speech in this audio clip accurately with timestamps in seconds (0 to ${chunk.durationSeconds.toFixed(1)}). Return strict JSON: {"language": "en", "segments": [{"start": 0.0, "end": 4.2, "text": "..."}]}. Do not invent speech if silent.`;
      const genRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.geminiModel)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  { file_data: { mime_type: 'audio/mpeg', file_uri: uploaded.uri } },
                  { text: prompt },
                ],
              },
            ],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: 'application/json',
            },
          }),
        },
      );

      if (!genRes.ok) {
        throw new Error(`Gemini transcription failed (HTTP ${genRes.status}): ${await genRes.text()}`);
      }

      const data = (await genRes.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const rawJsonText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      const parsed = geminiTranscriptSchema.parse(JSON.parse(rawJsonText));

      if (!language && parsed.language) language = parsed.language;

      for (const seg of parsed.segments) {
        const text = seg.text.trim();
        if (!text || seg.end <= seg.start) continue;
        const clampedStart = Math.max(0, Math.min(chunk.durationSeconds, seg.start));
        const clampedEnd = Math.max(clampedStart + 0.1, Math.min(chunk.durationSeconds, seg.end));

        allSegments.push({
          id: `seg-${segCounter++}`,
          start: Number((clampedStart + chunk.startOffsetSeconds).toFixed(3)),
          end: Number((clampedEnd + chunk.startOffsetSeconds).toFixed(3)),
          text,
        });
        fullTextParts.push(text);
      }
    } finally {
      await deleteGeminiFile(uploaded.name, apiKey);
    }
  }

  return {
    provider: `gemini:${env.geminiModel}`,
    language,
    fullText: fullTextParts.join(' ').trim(),
    segments: allSegments,
  };
}

export async function transcribeAudioChunks(chunks: AudioChunk[]): Promise<TranscriptionResult> {
  ensureAiConfigured();
  const env = getEnv();

  if (env.aiProvider === 'openai') {
    const client = new OpenAI({ apiKey: env.openaiApiKey });
    return transcribeWithOpenAICompatible(
      client,
      env.openaiTranscriptionModel,
      `openai:${env.openaiTranscriptionModel}`,
      chunks,
    );
  }

  if (env.aiProvider === 'groq') {
    const client = new OpenAI({
      apiKey: env.groqApiKey,
      baseURL: 'https://api.groq.com/openai/v1',
    });
    return transcribeWithOpenAICompatible(
      client,
      env.groqTranscriptionModel,
      `groq:${env.groqTranscriptionModel}`,
      chunks,
    );
  }

  return transcribeWithGemini(chunks);
}

function buildHookDetectionPrompt(
  segments: TranscriptSegment[],
  videoDurationSeconds: number,
): string {
  const maxClips = videoDurationSeconds < 60 ? 3 : videoDurationSeconds < 300 ? 6 : 10;
  const minClipSeconds = videoDurationSeconds < 20 ? 3 : 8;
  const maxClipSeconds = Math.min(90, Math.max(15, Math.floor(videoDurationSeconds * 0.85)));

  const formattedTranscript = segments
    .map((s) => `[${s.start.toFixed(2)}s - ${s.end.toFixed(2)}s] ${s.text}`)
    .join('\n');

  return `You are an expert short-form video editor analyzing a complete video transcript.
Total video duration: ${videoDurationSeconds.toFixed(2)} seconds.

Analyze the transcript below and identify up to ${maxClips} of the strongest, self-contained moments suitable for short-form clips.
Look specifically for:
- Strong opening hooks (statements or questions that grab attention immediately)
- Interesting conversations or debates
- Funny moments or witty remarks
- Emotional or authentic storytelling moments
- Surprising statements, twists, or reactions
- High-value insights or actionable information

Strict rules:
1. EVERY start_time and end_time MUST come directly from the transcript timestamps provided below (between 0 and ${videoDurationSeconds.toFixed(2)}). Never invent timestamps.
2. Each clip duration (end_time - start_time) should be between ${minClipSeconds}s and ${maxClipSeconds}s unless the entire video is shorter.
3. Align start_time and end_time to natural sentence/thought boundaries so the clip starts cleanly with a hook and ends cleanly.
4. Score each clip honestly from 1 to 100 based on viral hook strength, clarity, and standalone value.
5. Output ONLY valid JSON matching:
{
  "clips": [
    {
      "title": "Concise compelling clip title",
      "start_time": 12.4,
      "end_time": 44.8,
      "description": "1-2 sentence summary of what is discussed in this clip.",
      "hook_explanation": "Why the opening hook and payoff make this moment engaging.",
      "category": "hook" | "conversation" | "funny" | "emotional" | "surprising" | "reaction" | "insight",
      "score": 88
    }
  ]
}

TRANSCRIPT:
${formattedTranscript}`;
}

function snapTimestampToSegmentBoundary(
  target: number,
  segments: TranscriptSegment[],
  edge: 'start' | 'end',
): number {
  let best = target;
  let minDiff = 1.2; // Snap within 1.2 seconds if a clean segment boundary exists nearby
  for (const seg of segments) {
    const candidate = edge === 'start' ? seg.start : seg.end;
    const diff = Math.abs(candidate - target);
    if (diff < minDiff) {
      minDiff = diff;
      best = candidate;
    }
  }
  return Number(best.toFixed(3));
}

function intersectionOverUnion(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  const inter = Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
  const union = Math.max(aEnd, bEnd) - Math.min(aStart, bStart);
  return union > 0 ? inter / union : 0;
}

export function validateAndNormalizeDetectedClips(
  rawJson: unknown,
  segments: TranscriptSegment[],
  videoDurationSeconds: number,
): DetectedClipCandidate[] {
  const parsed = rawHookResponseSchema.parse(rawJson);
  const minDuration = videoDurationSeconds < 10 ? 2 : 4;

  const normalized: DetectedClipCandidate[] = [];

  for (const item of parsed.clips) {
    let start = Math.max(0, Math.min(videoDurationSeconds - minDuration, item.start_time));
    let end = Math.max(start + minDuration, Math.min(videoDurationSeconds, item.end_time));

    start = snapTimestampToSegmentBoundary(start, segments, 'start');
    end = snapTimestampToSegmentBoundary(end, segments, 'end');

    start = Math.max(0, Number(start.toFixed(3)));
    end = Math.min(videoDurationSeconds, Number(end.toFixed(3)));

    if (end - start < minDuration) {
      continue;
    }

    // Verify real speech overlaps this window so hallucinated silent clips are rejected
    const overlappingSpeech = segments.some((s) => s.end > start && s.start < end && s.text.trim().length > 0);
    if (!overlappingSpeech) {
      continue;
    }

    normalized.push({
      title: item.title.trim(),
      start_time: start,
      end_time: end,
      description: item.description.trim(),
      hook_explanation: item.hook_explanation.trim(),
      category: item.category,
      score: Math.round(Math.max(1, Math.min(100, item.score))),
    });
  }

  // Sort by score descending, then deduplicate heavily overlapping clips (>70% IoU)
  normalized.sort((a, b) => b.score - a.score);
  const deduped: DetectedClipCandidate[] = [];
  for (const candidate of normalized) {
    const duplicate = deduped.some(
      (kept) =>
        intersectionOverUnion(
          kept.start_time,
          kept.end_time,
          candidate.start_time,
          candidate.end_time,
        ) > 0.7,
    );
    if (!duplicate) {
      deduped.push(candidate);
    }
  }

  return deduped;
}

export async function detectHooksFromTranscript(
  segments: TranscriptSegment[],
  videoDurationSeconds: number,
): Promise<DetectedClipCandidate[]> {
  ensureAiConfigured();
  if (segments.length === 0) {
    throw new Error('Cannot detect hooks because the video transcript contains no spoken segments.');
  }

  const env = getEnv();
  const prompt = buildHookDetectionPrompt(segments, videoDurationSeconds);
  let rawJsonText = '';

  if (env.aiProvider === 'openai' || env.aiProvider === 'groq') {
    const client =
      env.aiProvider === 'openai'
        ? new OpenAI({ apiKey: env.openaiApiKey })
        : new OpenAI({ apiKey: env.groqApiKey, baseURL: 'https://api.groq.com/openai/v1' });
    const model = env.aiProvider === 'openai' ? env.openaiChatModel : env.groqChatModel;

    const completion = await client.chat.completions.create({
      model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: 'You output strictly valid JSON containing timestamped video clip selections grounded in the provided transcript.',
        },
        { role: 'user', content: prompt },
      ],
    });
    rawJsonText = completion.choices[0]?.message?.content || '{}';
  } else {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.geminiModel)}:generateContent?key=${encodeURIComponent(env.geminiApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json',
          },
        }),
      },
    );

    if (!res.ok) {
      throw new Error(`Gemini hook analysis failed (HTTP ${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    rawJsonText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  }

  const parsedJson = JSON.parse(rawJsonText) as unknown;
  const clips = validateAndNormalizeDetectedClips(parsedJson, segments, videoDurationSeconds);

  if (clips.length === 0) {
    throw new Error('AI analysis did not find any valid spoken clip segments within the video bounds.');
  }

  return clips;
}
