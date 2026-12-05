import type { SubtitleCue, TranscriptSegment } from '../types/domain.js';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function formatSrtTime(seconds: number): string {
  const safe = Math.max(0, seconds);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);
  return `${pad2(hrs)}:${pad2(min)}:${pad2(sec)},${pad3(ms)}`;
}

export function formatAssTime(seconds: number): string {
  const safe = Math.max(0, seconds);
  const totalCs = Math.round(safe * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);
  return `${hrs}:${pad2(min)}:${pad2(sec)}.${pad2(cs)}`;
}

function escapeAssText(text: string): string {
  return text
    .replaceAll('\\', '\\\\')
    .replaceAll('{', '\\{')
    .replaceAll('}', '\\}')
    .replace(/\r?\n/g, '\\N')
    .trim();
}

/**
 * Derive clip-relative subtitle cues from transcript segments overlapping [clipStart, clipEnd].
 * Uses word-level timestamps when available for clean short-form caption pacing.
 */
export function buildClipSubtitlesFromTranscript(
  segments: TranscriptSegment[],
  clipStart: number,
  clipEnd: number,
): SubtitleCue[] {
  const clipDuration = Math.max(0, clipEnd - clipStart);
  if (clipDuration <= 0 || !Array.isArray(segments) || segments.length === 0) {
    return [];
  }

  const cues: SubtitleCue[] = [];
  let cueIndex = 1;

  for (const seg of segments) {
    if (seg.end <= clipStart || seg.start >= clipEnd) continue;

    if (Array.isArray(seg.words) && seg.words.length > 0) {
      const relevantWords = seg.words.filter(
        (w) => w.end > clipStart && w.start < clipEnd && w.word.trim().length > 0,
      );

      let buffer: typeof relevantWords = [];
      let charCount = 0;

      const flushBuffer = () => {
        if (buffer.length === 0) return;
        const first = buffer[0]!;
        const last = buffer[buffer.length - 1]!;
        const start = Math.max(0, Number((first.start - clipStart).toFixed(3)));
        const end = Math.min(clipDuration, Number((last.end - clipStart).toFixed(3)));
        const text = buffer
          .map((w) => w.word.trim())
          .join(' ')
          .replace(/\s+([,.!?;:])/g, '$1')
          .trim();

        if (text && end - start >= 0.08) {
          cues.push({ id: `cue-${cueIndex++}`, start, end, text });
        }
        buffer = [];
        charCount = 0;
      };

      for (const word of relevantWords) {
        const cleanWord = word.word.trim();
        const nextChars = charCount + cleanWord.length + (buffer.length > 0 ? 1 : 0);
        const span = buffer.length > 0 ? word.end - buffer[0]!.start : 0;

        if (buffer.length >= 6 || nextChars > 36 || span > 3.2) {
          flushBuffer();
        }
        buffer.push(word);
        charCount += cleanWord.length + (buffer.length > 1 ? 1 : 0);

        if (/[.!?]$/.test(cleanWord) && buffer.length >= 2) {
          flushBuffer();
        }
      }
      flushBuffer();
    } else {
      const start = Math.max(0, Number((seg.start - clipStart).toFixed(3)));
      const end = Math.min(clipDuration, Number((seg.end - clipStart).toFixed(3)));
      const text = seg.text.trim();
      if (text && end - start >= 0.08) {
        cues.push({
          id: `cue-${cueIndex++}`,
          start,
          end,
          text,
        });
      }
    }
  }

  return cues;
}

export function generateSrt(cues: SubtitleCue[]): string {
  const valid = cues
    .filter((c) => c.text.trim().length > 0 && c.end > c.start)
    .sort((a, b) => a.start - b.start);

  return valid
    .map(
      (cue, idx) =>
        `${idx + 1}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${cue.text.trim()}`,
    )
    .join('\n\n')
    .concat(valid.length > 0 ? '\n' : '');
}

export function generateAss(cues: SubtitleCue[], width: number, height: number): string {
  const isVertical = height > width;
  const fontSize = isVertical
    ? Math.round(width * 0.056)
    : Math.round(height * 0.054);
  const marginV = isVertical
    ? Math.round(height * 0.14)
    : Math.round(height * 0.08);
  const marginLR = Math.round(width * 0.08);
  const outline = Math.max(2, Math.round(fontSize * 0.08));

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,${fontSize},&H00FFFFFF,&H000000FF,&H00111111,&H80000000,-1,0,0,0,100,100,0,0,1,${outline},1,2,${marginLR},${marginLR},${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const valid = cues
    .filter((c) => c.text.trim().length > 0 && c.end > c.start)
    .sort((a, b) => a.start - b.start);

  const lines = valid.map(
    (cue) =>
      `Dialogue: 0,${formatAssTime(cue.start)},${formatAssTime(cue.end)},Default,,0,0,0,,${escapeAssText(cue.text)}`,
  );

  return `${header}\n${lines.join('\n')}\n`;
}
