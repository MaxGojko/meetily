import { describe, expect, test } from 'bun:test';
import type { LiveNote, Transcript } from '../../src/types';
import {
  computeMeetingStats,
  filterTombstoned,
  formatTranscriptForCopy,
  historySegmentToTranscript,
  liveNoteToTranscript,
  mergeTranscripts,
  prepareTranscriptsForSave,
  removeTranscriptFromList,
  resolveEditCommit,
  segmentDisplayText,
  sortTranscripts,
  transcriptToSegment,
  transcriptTextsForAnalysis,
  updateTranscriptTextInList,
} from '../../src/lib/liveNotes';
import { parseNoteError, isAudioMuteState } from '../../src/services/noteService';

function seg(seq: number, start: number, text = `t${seq}`, extra: Partial<Transcript> = {}): Transcript {
  return {
    id: `id-${seq}`,
    text,
    timestamp: '10:00:00',
    sequence_id: seq,
    chunk_start_time: start,
    audio_start_time: start,
    audio_end_time: start + 2,
    duration: 2,
    confidence: 0.9,
    ...extra,
  };
}

function note(seq: number, start: number, extra: Partial<LiveNote> = {}): LiveNote {
  return {
    id: `note-${seq}`,
    text: '',
    timestamp: '10:01:00',
    source: 'note',
    sequence_id: seq,
    chunk_start_time: start,
    is_partial: false,
    confidence: 1,
    audio_start_time: start,
    audio_end_time: start,
    duration: 0,
    kind: 'note',
    image_file: null,
    ...extra,
  };
}

describe('ordering and merge', () => {
  test('notes land at their chronological position among engine segments', () => {
    const engine = [seg(1, 0), seg(2, 5), seg(3, 10)];
    const n = liveNoteToTranscript(note(1001, 7.5));
    const merged = mergeTranscripts(engine, [n], new Set());
    expect(merged.map(t => t.id)).toEqual(['id-1', 'id-2', 'note-1001', 'id-3']);
  });

  test('late engine segment sorts before an earlier-added note with a later time', () => {
    const list = mergeTranscripts([seg(1, 0)], [liveNoteToTranscript(note(1001, 12))], new Set());
    const merged = mergeTranscripts(list, [seg(2, 8)], new Set());
    expect(merged.map(t => t.id)).toEqual(['id-1', 'id-2', 'note-1001']);
  });

  test('ties on start time fall back to sequence_id, and sorting is stable', () => {
    const a = seg(5, 3);
    const b = liveNoteToTranscript(note(4, 3));
    expect(sortTranscripts([a, b]).map(t => t.id)).toEqual(['note-4', 'id-5']);
    const c = { ...seg(9, 1), id: 'c' };
    const d = { ...seg(9, 1), id: 'd' };
    expect(sortTranscripts([c, d]).map(t => t.id)).toEqual(['c', 'd']);
  });

  test('falls back to audio_start_time when chunk_start_time is missing', () => {
    const a = seg(1, 4, 'a', { chunk_start_time: undefined });
    const b = seg(2, 2, 'b');
    expect(sortTranscripts([a, b]).map(t => t.text)).toEqual(['b', 'a']);
  });

  test('tombstoned sequence ids are never merged back', () => {
    const prev = [seg(1, 0)];
    const merged = mergeTranscripts(prev, [seg(2, 3), seg(3, 6)], new Set([2]));
    expect(merged.map(t => t.sequence_id)).toEqual([1, 3]);
    expect(filterTombstoned([seg(1, 0), seg(2, 1)], new Set([1])).map(t => t.sequence_id)).toEqual([2]);
  });

  test('an edited row is not overwritten by a later update with the same sequence_id', () => {
    const edited = updateTranscriptTextInList([seg(1, 0, 'orig')], 'id-1', 'fixed');
    expect(edited[0]).toMatchObject({ text: 'fixed', edited: true });
    const merged = mergeTranscripts(edited, [seg(1, 0, 'engine again')], new Set());
    expect(merged).toBe(edited);
    expect(merged[0].text).toBe('fixed');
  });

  test('merge returns prev when nothing is new and drops rows without sequence_id', () => {
    const prev = [seg(1, 0)];
    expect(mergeTranscripts(prev, [seg(1, 0)], new Set())).toBe(prev);
    expect(mergeTranscripts(prev, [{ ...seg(2, 1), sequence_id: undefined }], new Set())).toBe(prev);
    // duplicates inside one batch are collapsed
    expect(mergeTranscripts([], [seg(2, 1, 'x'), seg(2, 1, 'y')], new Set()).map(t => t.text)).toEqual(['x']);
  });

  test('update/remove return prev for unknown ids', () => {
    const prev = [seg(1, 0)];
    expect(updateTranscriptTextInList(prev, 'nope', 'x')).toBe(prev);
    expect(removeTranscriptFromList(prev, 'nope')).toBe(prev);
    expect(removeTranscriptFromList(prev, 'id-1')).toEqual([]);
  });
});

describe('conversions', () => {
  test('LiveNote → Transcript keeps kind, image file and clock', () => {
    const t = liveNoteToTranscript(note(7, 75.2, { kind: 'image', image_file: 'abc.png', text: '' }));
    expect(t).toMatchObject({ id: 'note-7', kind: 'image', image_file: 'abc.png', chunk_start_time: 75.2, audio_start_time: 75.2, sequence_id: 7, is_partial: false });
  });

  test('history segments keep kind/image_file and default to transcript', () => {
    const h = historySegmentToTranscript({ id: 'h1', text: 'x', display_time: '00:01', sequence_id: 3, audio_start_time: 1, audio_end_time: 2, duration: 1, confidence: 1, kind: 'image', image_file: 'a.png' });
    expect(h).toMatchObject({ kind: 'image', image_file: 'a.png', timestamp: '00:01', chunk_start_time: 1 });
    const plain = historySegmentToTranscript({ id: 'h2', text: 'y', display_time: '00:02', sequence_id: 4, audio_start_time: 2 });
    expect(plain.kind).toBeUndefined();
    expect('edited' in plain).toBe(false);
    const edited = historySegmentToTranscript({ id: 'h3', text: 'Oh no, ship it\nFriday', display_time: '00:03', sequence_id: 5, audio_start_time: 3, edited: true });
    expect(edited).toMatchObject({ edited: true, text: 'Oh no, ship it\nFriday' });
    expect(transcriptToSegment(edited).edited).toBe(true);
  });

  test('segments carry kind, imageFile, sequenceId and edited', () => {
    expect(transcriptToSegment({ ...seg(3, 1), kind: 'image', image_file: 'b.png', edited: true })).toMatchObject({
      id: 'id-3', timestamp: 1, kind: 'image', imageFile: 'b.png', sequenceId: 3, edited: true,
    });
    expect(transcriptToSegment(seg(4, 2)).kind).toBe('transcript');
  });
});

describe('copy formatting', () => {
  test('notes and images are labelled', () => {
    const text = formatTranscriptForCopy([
      seg(1, 5, 'hello there'),
      { ...liveNoteToTranscript(note(2, 65)), text: 'remember this' },
      { ...liveNoteToTranscript(note(3, 125, { kind: 'image', image_file: 'x.png' })), text: 'whiteboard' },
      liveNoteToTranscript(note(4, 130, { kind: 'image', image_file: 'y.png' })),
    ]);
    expect(text).toBe([
      '[00:05] hello there',
      '[01:05] [Note] remember this',
      '[02:05] [Image] whiteboard',
      '[02:10] [Image]',
    ].join('\n'));
  });
});

describe('save payload and analytics', () => {
  test('blank notes are dropped; kind/image_file explicit; edited sent only when true', () => {
    const out = prepareTranscriptsForSave([
      { ...seg(1, 0, 'a'), edited: true },
      liveNoteToTranscript(note(2, 1)),
      { ...liveNoteToTranscript(note(3, 2)), text: '  ' },
      { ...liveNoteToTranscript(note(4, 3)), text: 'keep' },
      liveNoteToTranscript(note(5, 4, { kind: 'image', image_file: 'p.png' })),
    ]);
    expect(out.map(t => t.sequence_id)).toEqual([1, 4, 5]);
    expect(out[0].kind).toBe('transcript');
    expect(out[0].edited).toBe(true);
    expect('edited' in out[1]).toBe(false);
    expect('image_file' in out[0]).toBe(false);
    expect(out[2]).toMatchObject({ kind: 'image', image_file: 'p.png', text: '' });
  });

  test('stats ignore uncaptioned images and survive zero durations', () => {
    expect(computeMeetingStats([])).toEqual({ durationSeconds: 0, wordCount: 0, wordsPerMinute: 0 });
    const onlyNote = [liveNoteToTranscript(note(1, 0))];
    expect(computeMeetingStats(onlyNote)).toEqual({ durationSeconds: 0, wordCount: 0, wordsPerMinute: 0 });
    const stats = computeMeetingStats([
      seg(1, 0, 'one two three'), // ends at 2
      liveNoteToTranscript(note(2, 50, { kind: 'image', image_file: 'p.png' })),
      seg(3, 58, 'four'), // ends at 60
    ]);
    expect(stats.durationSeconds).toBe(60);
    expect(stats.wordCount).toBe(4);
    expect(stats.wordsPerMinute).toBe(4);
    expect(transcriptTextsForAnalysis([seg(1, 0, ' x '), liveNoteToTranscript(note(2, 1, { kind: 'image' }))])).toEqual(['x']);
  });
});

describe('editor commit rules', () => {
  test('unchanged is a no-op', () => {
    expect(resolveEditCommit('transcript', 'abc', 'abc')).toEqual({ action: 'noop' });
    expect(resolveEditCommit('note', 'abc', ' abc ')).toEqual({ action: 'noop' });
  });
  test('empty note deletes, empty transcript restores, empty caption clears', () => {
    expect(resolveEditCommit('note', 'abc', '')).toEqual({ action: 'delete' });
    expect(resolveEditCommit('note', '', '  ')).toEqual({ action: 'delete' });
    expect(resolveEditCommit('transcript', 'abc', '')).toEqual({ action: 'noop' });
    expect(resolveEditCommit(undefined, 'abc', '')).toEqual({ action: 'noop' });
    expect(resolveEditCommit('image', 'cap', '')).toEqual({ action: 'save', text: '' });
    expect(resolveEditCommit('image', '', '')).toEqual({ action: 'noop' });
  });
  test('changed text is saved trimmed', () => {
    expect(resolveEditCommit('transcript', 'abc', ' abd\n')).toEqual({ action: 'save', text: 'abd' });
  });
});

describe('display text', () => {
  test('filler words are removed only from unedited engine text', () => {
    expect(segmentDisplayText('um so uh yes', 'transcript', false)).toBe('so yes');
    expect(segmentDisplayText('um so uh yes', 'transcript', true)).toBe('um so uh yes');
    expect(segmentDisplayText('um so uh yes', 'note', false)).toBe('um so uh yes');
    expect(segmentDisplayText('   ', 'transcript', false)).toBe('');
  });
});

describe('noteService helpers', () => {
  test('error codes', () => {
    expect(parseNoteError('not_recording')).toEqual({ code: 'not_recording' });
    expect(parseNoteError(new Error('clipboard_empty'))).toEqual({ code: 'clipboard_empty' });
    expect(parseNoteError('clipboard_unavailable: no display')).toEqual({ code: 'clipboard_unavailable', detail: 'no display' });
    expect(parseNoteError('boom')).toEqual({ code: 'unknown', detail: 'boom' });
  });
  test('mute state validation', () => {
    expect(isAudioMuteState({ microphone_muted: true, system_muted: false })).toBe(true);
    expect(isAudioMuteState({ is_recording: true })).toBe(false);
    expect(isAudioMuteState(null)).toBe(false);
  });
});
