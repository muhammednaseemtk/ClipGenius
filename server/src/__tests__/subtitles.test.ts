import { describe, expect, it } from 'vitest';
import {
  buildClipSubtitlesFromTranscript,
  formatAssTime,
  formatSrtTime,
  generateAss,
  generateSrt,
} from '../services/subtitles.js';
import type { TranscriptSegment } from '../types/domain.js';

describe('Subtitle generation and transcript alignment', () => {
  it('formats SRT and ASS timestamps accurately', () => {
    expect(formatSrtTime(0)).toBe('00:00:00,000');
    expect(formatSrtTime(65.25)).toBe('00:01:05,250');
    expect(formatAssTime(65.25)).toBe('0:01:05.25');
  });

  it('derives clip-relative subtitle cues using word timestamps', () => {
    const segments: TranscriptSegment[] = [
      {
        id: 'seg-1',
        start: 10.0,
        end: 15.0,
        text: 'Nobody talks about this rule in startups.',
        words: [
          { word: 'Nobody', start: 10.0, end: 10.5 },
          { word: 'talks', start: 10.5, end: 10.9 },
          { word: 'about', start: 10.9, end: 11.3 },
          { word: 'this', start: 11.3, end: 11.6 },
          { word: 'rule', start: 11.6, end: 12.0 },
          { word: 'in', start: 12.0, end: 12.2 },
          { word: 'startups.', start: 12.2, end: 12.9 },
        ],
      },
    ];

    const cues = buildClipSubtitlesFromTranscript(segments, 10.0, 14.0);
    expect(cues.length).toBeGreaterThanOrEqual(1);
    expect(cues[0]!.start).toBe(0);
    expect(cues[cues.length - 1]!.end).toBeLessThanOrEqual(4.0);
    expect(cues.map((c) => c.text).join(' ')).toContain('Nobody talks about this rule in startups.');
  });

  it('generates valid SRT and ASS scripts', () => {
    const cues = [{ id: '1', start: 0.5, end: 2.5, text: 'Hello {world}' }];
    const srt = generateSrt(cues);
    expect(srt).toContain('1\n00:00:00,500 --> 00:00:02,500\nHello {world}');

    const ass = generateAss(cues, 1080, 1920);
    expect(ass).toContain('PlayResX: 1080');
    expect(ass).toContain('PlayResY: 1920');
    expect(ass).toContain('Hello \\{world\\}');
  });
});
