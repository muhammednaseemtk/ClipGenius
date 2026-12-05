import { describe, expect, it } from 'vitest';
import {
  AiConfigurationError,
  detectHooksFromTranscript,
  transcribeAudioChunks,
  validateAndNormalizeDetectedClips,
} from '../services/ai.js';
import type { TranscriptSegment } from '../types/domain.js';

describe('AI hook validation and config safety', () => {
  const segments: TranscriptSegment[] = [
    { id: 's1', start: 5.0, end: 12.2, text: 'Here is the biggest mistake developers make.' },
    { id: 's2', start: 12.4, end: 22.0, text: 'They optimize before measuring bottlenecks.' },
    { id: 's3', start: 45.0, end: 58.0, text: 'And that is why latency doubled overnight.' },
  ];

  it('snaps timestamps, rejects silent hallucinations, and deduplicates heavy overlaps', () => {
    const raw = {
      clips: [
        {
          title: 'Biggest Developer Mistake',
          start_time: 5.4,
          end_time: 21.8,
          description: 'Explains premature optimization.',
          hook_explanation: 'Strong contrarian opener.',
          category: 'hook',
          score: 91,
        },
        {
          title: 'Duplicate Overlap Clip',
          start_time: 5.0,
          end_time: 22.0,
          description: 'Duplicate of the first clip.',
          hook_explanation: 'Overlapping clip.',
          category: 'insight',
          score: 75,
        },
        {
          title: 'Silent Hallucination',
          start_time: 26.0,
          end_time: 38.0,
          description: 'No speech exists between 22s and 45s.',
          hook_explanation: 'Should be rejected.',
          category: 'hook',
          score: 99,
        },
      ],
    };

    const result = validateAndNormalizeDetectedClips(raw, segments, 65);
    expect(result).toHaveLength(1);
    expect(result[0]!.title).toBe('Biggest Developer Mistake');
    expect(result[0]!.start_time).toBe(5);
    expect(result[0]!.end_time).toBe(22);
    expect(result[0]!.score).toBe(91);
  });

  it('refuses to generate fake results when AI API key is not configured', async () => {
    const savedOpenAi = process.env.OPENAI_API_KEY;
    const savedGemini = process.env.GEMINI_API_KEY;
    const savedGroq = process.env.GROQ_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;

    try {
      await expect(transcribeAudioChunks([])).rejects.toBeInstanceOf(AiConfigurationError);
      await expect(detectHooksFromTranscript(segments, 60)).rejects.toBeInstanceOf(
        AiConfigurationError,
      );
    } finally {
      if (savedOpenAi !== undefined) process.env.OPENAI_API_KEY = savedOpenAi;
      if (savedGemini !== undefined) process.env.GEMINI_API_KEY = savedGemini;
      if (savedGroq !== undefined) process.env.GROQ_API_KEY = savedGroq;
    }
  });
});
