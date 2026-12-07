import { describe, expect, test } from 'bun:test';
import type { Transcript } from '../../src/types';
import {
  buildSummaryTranscriptPayload,
  countTranscriptWords,
  formatCopyTranscriptLine,
  formatRowTime,
  formatSummaryTranscriptLine,
  formatTranscriptCopyText,
} from '../../src/lib/summaryTranscript';

function row(start: number | undefined, text: string, extra: Partial<Transcript> = {}): Transcript {
  return { id: `id-${start}-${text}`, text, timestamp: '10:00:00', audio_start_time: start, ...extra };
}

describe('formatRowTime', () => {
  test('formats recording-relative seconds and falls back to the wall-clock timestamp', () => {
    expect(formatRowTime(0, 'x')).toBe('[00:00]');
    expect(formatRowTime(75.9, 'x')).toBe('[01:15]');
    expect(formatRowTime(3725, 'x')).toBe('[62:05]');
    expect(formatRowTime(undefined, '10:00:00')).toBe('10:00:00');
    expect(formatRowTime(Number.NaN, '10:00:00')).toBe('10:00:00');
  });
});

describe('summary transcript lines', () => {
  test('engine rows are unchanged', () => {
    expect(formatSummaryTranscriptLine(row(5, 'hello there'))).toBe('[00:05] hello there');
    expect(formatSummaryTranscriptLine(row(5, 'hello', { kind: 'transcript' }))).toBe('[00:05] hello');
    // legacy rows without audio time keep the old fallback
    expect(formatSummaryTranscriptLine(row(undefined, 'old'))).toBe('10:00:00 old');
  });

  test('typed notes get the [Note] marker; blank notes are skipped', () => {
    expect(formatSummaryTranscriptLine(row(75, ' decide budget ', { kind: 'note' }))).toBe('[01:15] [Note] decide budget');
    expect(formatSummaryTranscriptLine(row(75, '   ', { kind: 'note' }))).toBeNull();
  });

  test('picture notes get the [Image note: file] marker, no trailing space without caption', () => {
    expect(formatSummaryTranscriptLine(row(80, 'whiteboard', { kind: 'image', image_file: 'abc-1_2.png' })))
      .toBe('[01:20] [Image note: abc-1_2.png] whiteboard');
    expect(formatSummaryTranscriptLine(row(80, '', { kind: 'image', image_file: 'abc.jpg' })))
      .toBe('[01:20] [Image note: abc.jpg]');
  });

  test('picture notes with a missing/invalid file fall back to [Image] caption or are skipped', () => {
    expect(formatSummaryTranscriptLine(row(80, 'cap', { kind: 'image', image_file: null }))).toBe('[01:20] [Image] cap');
    expect(formatSummaryTranscriptLine(row(80, 'cap', { kind: 'image', image_file: '../evil.png' }))).toBe('[01:20] [Image] cap');
    expect(formatSummaryTranscriptLine(row(80, '', { kind: 'image', image_file: 'x.gif' }))).toBeNull();
    expect(formatSummaryTranscriptLine(row(80, '', { kind: 'image' }))).toBeNull();
  });

  test('payload: marker text in order, language texts without markers, file names or blanks', () => {
    const payload = buildSummaryTranscriptPayload([
      row(1, 'hola a todos'),
      row(2, 'nota escrita', { kind: 'note' }),
      row(3, '', { kind: 'image', image_file: 'p1.png' }),
      row(4, 'pizarra', { kind: 'image', image_file: 'p2.png' }),
      row(5, '', { kind: 'note' }),
    ]);
    expect(payload.transcriptText).toBe([
      '[00:01] hola a todos',
      '[00:02] [Note] nota escrita',
      '[00:03] [Image note: p1.png]',
      '[00:04] [Image note: p2.png] pizarra',
    ].join('\n'));
    expect(payload.transcriptTexts).toEqual(['hola a todos', 'nota escrita', 'pizarra']);
    for (const text of payload.transcriptTexts) {
      expect(text).not.toContain('[');
      expect(text).not.toContain('.png');
    }
  });

  test('a meeting with only uncaptioned pictures still produces summary text', () => {
    const payload = buildSummaryTranscriptPayload([row(3, '', { kind: 'image', image_file: 'p1.png' })]);
    expect(payload.transcriptText).toBe('[00:03] [Image note: p1.png]');
    expect(payload.transcriptTexts).toEqual([]);
  });
});

describe('copy transcript', () => {
  test('formats all kinds with markdown hard breaks', () => {
    expect(formatCopyTranscriptLine(row(5, 'hi'))).toBe('[00:05] hi  ');
    expect(formatCopyTranscriptLine(row(6, 'typed', { kind: 'note' }))).toBe('[00:06] [Note] typed  ');
    expect(formatCopyTranscriptLine(row(7, 'cap', { kind: 'image', image_file: 'a.png' }))).toBe('[00:07] [Image] cap  ');
    expect(formatCopyTranscriptLine(row(8, '', { kind: 'image', image_file: 'a.png' }))).toBe('[00:08] [Image]  ');
    expect(formatCopyTranscriptLine(row(9, ' ', { kind: 'note' }))).toBeNull();
    expect(formatTranscriptCopyText([row(5, 'hi'), row(9, '', { kind: 'note' }), row(10, 'n', { kind: 'note' })]))
      .toBe('[00:05] hi  \n[00:10] [Note] n  ');
  });

  test('word count ignores markers and empty captions', () => {
    expect(countTranscriptWords([
      row(1, 'one two'),
      row(2, 'three', { kind: 'note' }),
      row(3, '', { kind: 'image', image_file: 'a.png' }),
      row(4, '  ', {}),
    ])).toBe(3);
    expect(countTranscriptWords([])).toBe(0);
  });
});
