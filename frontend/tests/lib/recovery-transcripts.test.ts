import { describe, expect, test } from 'bun:test';
import { prepareTranscriptsForSave } from '../../src/lib/liveNotes';
import {
  recoveryPreviewText,
  sortStoredTranscripts,
  storedTranscriptsForSave,
  type StoredTranscriptLike,
} from '../../src/lib/recoveryTranscripts';

const engine = (id: number, seq: number, start: number, text: string): StoredTranscriptLike => ({
  id, meetingId: 'm', text, timestamp: '10:00:00', confidence: 0.9, sequenceId: seq, sequence_id: seq,
  storedAt: 1, chunk_start_time: start, audio_start_time: start, audio_end_time: start + 2, duration: 2,
  is_partial: false,
});

const rows: StoredTranscriptLike[] = [
  engine(1, 1, 0, 'first'),
  engine(2, 2, 5, 'second edited'),
  engine(3, 3, 10, 'third'),
  {
    id: 'note-a', meetingId: 'm', text: 'typed', timestamp: '10:00:06', confidence: 1, sequence_id: 100001,
    sequenceId: 100001, storedAt: 1, chunk_start_time: 6, audio_start_time: 6, audio_end_time: 6, duration: 0,
    kind: 'note', image_file: null, edited: true,
  },
  {
    id: 'note-b', meetingId: 'm', text: '', timestamp: '10:00:07', confidence: 1, sequence_id: 100002,
    sequenceId: 100002, storedAt: 1, chunk_start_time: 7, audio_start_time: 7, audio_end_time: 7, duration: 0,
    kind: 'image', image_file: 'pic.png',
  },
];

describe('recovery transcripts', () => {
  test('sorts chronologically, not by sequence id', () => {
    expect(sortStoredTranscripts(rows).map(r => r.id)).toEqual([1, 2, 'note-a', 'note-b', 3]);
  });

  test('save items keep text, kind and image_file in chronological order', () => {
    const items = storedTranscriptsForSave(rows);
    expect(items.map(t => [t.id, t.kind, t.text, t.image_file ?? null])).toEqual([
      ['1', 'transcript', 'first', null],
      ['2', 'transcript', 'second edited', null],
      ['note-a', 'note', 'typed', null],
      ['note-b', 'image', '', 'pic.png'],
      ['3', 'transcript', 'third', null],
    ]);
    expect(items[2].sequence_id).toBe(100001);
    const saved = prepareTranscriptsForSave(items);
    expect(saved).toHaveLength(5);
    expect(saved[3]).toMatchObject({ kind: 'image', image_file: 'pic.png', text: '' });
    // user-edited rows stay flagged (shown verbatim after saving), others carry no flag
    expect(items[2].edited).toBe(true);
    expect(saved[2].edited).toBe(true);
    expect('edited' in saved[0]).toBe(false);
    expect('edited' in items[0]).toBe(false);
  });

  test('old rows without sequence_id / chunk_start_time still convert', () => {
    const [item] = storedTranscriptsForSave([{ id: 9, text: 'x', timestamp: 't', sequenceId: 4, audio_start_time: 2 }]);
    expect(item).toMatchObject({ id: '9', sequence_id: 4, chunk_start_time: 2, kind: 'transcript' });
    expect(item.image_file).toBeUndefined();
  });

  test('preview text for each kind', () => {
    expect(recoveryPreviewText(rows[0])).toBe('first');
    expect(recoveryPreviewText(rows[3])).toBe('[Note] typed');
    expect(recoveryPreviewText(rows[4])).toBe('[Image]');
    expect(recoveryPreviewText({ ...rows[4], text: 'board' })).toBe('[Image] board');
  });
});
