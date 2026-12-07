import { afterAll, expect, mock, test } from 'bun:test';
import { act, create } from 'react-test-renderer';

const mocked = [
  '../../src/contexts/RecordingStateContext',
  '../../src/services/transcriptService',
  '../../src/services/recordingService',
  '../../src/services/indexedDBService',
  '../../src/services/noteService',
  'sonner',
];
const originals = await Promise.all(mocked.map(async path => [path, { ...await import(path) }] as const));
afterAll(() => { for (const [path, exports] of originals) mock.module(path, () => exports); });

let onUpdate: ((u: any) => void) | undefined;
let onStarted: (() => void) | undefined;
const noteCalls: Array<[string, ...any[]]> = [];
const idbCalls: Array<[string, ...any[]]> = [];
const toasts: string[] = [];
let addTextResult: any;
let clipboardError: any = 'clipboard_empty';

mock.module('../../src/contexts/RecordingStateContext', () => ({
  useRecordingState: () => ({ isRecording: false }),
}));
mock.module('../../src/services/transcriptService', () => ({ transcriptService: {
  onTranscriptUpdate: async (cb: any) => { onUpdate = cb; return () => {}; },
  getTranscriptHistory: async () => [],
} }));
mock.module('../../src/services/recordingService', () => ({ recordingService: {
  onRecordingStarted: async (cb: any) => { onStarted = cb; return () => {}; },
  onRecordingStopped: async () => () => {},
  getRecordingMeetingName: async () => 'Test meeting',
} }));
mock.module('../../src/services/indexedDBService', () => ({ indexedDBService: {
  init: async () => {},
  saveMeetingMetadata: async () => {},
  getMeetingMetadata: async () => null,
  saveTranscript: async (...args: any[]) => { idbCalls.push(['save', ...args]); },
  updateTranscriptText: async (...args: any[]) => { idbCalls.push(['update', ...args]); },
  deleteTranscriptBySequence: async (...args: any[]) => { idbCalls.push(['delete', ...args]); },
  markMeetingSaved: async () => {},
} }));
mock.module('../../src/services/noteService', () => ({
  noteService: {
    addTextNote: async (text: string) => { noteCalls.push(['add', text]); return addTextResult; },
    addNoteFromClipboard: async () => { throw clipboardError; },
    updateNoteText: async (...args: any[]) => { noteCalls.push(['update', ...args]); },
    deleteNote: async (...args: any[]) => { noteCalls.push(['delete', ...args]); throw new Error('backend down'); },
  },
  parseNoteError: (originals.find(([p]) => p === '../../src/services/noteService')![1] as any).parseNoteError,
}));
const toastFn: any = (m: string) => { toasts.push(m); };
toastFn.success = toastFn; toastFn.error = toastFn; toastFn.info = toastFn; toastFn.warning = toastFn;
mock.module('sonner', () => ({ toast: toastFn }));

const { TranscriptProvider, useTranscripts } = await import('../../src/contexts/TranscriptContext');

const update = (seq: number, start: number, text: string) => ({
  text, timestamp: '10:00:00', source: 'Audio', sequence_id: seq, chunk_start_time: start,
  is_partial: false, confidence: 0.9, audio_start_time: start, audio_end_time: start + 1, duration: 1,
});
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

test('edits stick, deletes are tombstoned, notes are ordered and mirrored', async () => {
  let ctx: ReturnType<typeof useTranscripts>;
  function Probe() { ctx = useTranscripts(); return null; }
  let view: ReturnType<typeof create>;
  const warn = console.warn;
  console.warn = () => {};
  await act(async () => { view = create(<TranscriptProvider><Probe /></TranscriptProvider>); });
  try {
    await act(async () => { await onStarted!(); });
    await act(async () => { await wait(0); });
    expect(ctx!.currentMeetingId).toBeTruthy();

    await act(async () => {
      onUpdate!(update(1, 0, 'first'));
      onUpdate!(update(2, 10, 'second'));
      await wait(30);
    });
    expect(ctx!.transcripts.map(t => t.text)).toEqual(['first', 'second']);

    // edit row 1, then the engine re-sends the same sequence id
    const firstId = ctx!.transcripts[0].id;
    await act(async () => {
      ctx!.updateTranscriptText(firstId, 'first (fixed)');
      // the ref is updated synchronously (the save snapshot at stop reads it right after a commit)
      expect(ctx!.transcriptsRef.current[0]).toMatchObject({ text: 'first (fixed)', edited: true });
    });
    await act(async () => { onUpdate!(update(1, 0, 'first again')); await wait(30); });
    expect(ctx!.transcripts[0]).toMatchObject({ text: 'first (fixed)', edited: true });
    expect(noteCalls).toContainEqual(['update', 1, 'first (fixed)']);
    expect(idbCalls.some(c => c[0] === 'update' && c[2] === 1 && c[3] === 'first (fixed)')).toBe(true);

    // delete row 2 (backend mirror fails: UI keeps the delete), then it is re-sent
    const secondId = ctx!.transcripts[1].id;
    await act(async () => { ctx!.deleteTranscript(secondId); await wait(0); });
    await act(async () => { onUpdate!(update(2, 10, 'second again')); await wait(30); });
    expect(ctx!.transcripts.map(t => t.sequence_id)).toEqual([1]);
    expect(noteCalls).toContainEqual(['delete', 2, null]);
    expect(idbCalls.some(c => c[0] === 'delete' && c[2] === 2)).toBe(true);

    // add a note at t=5 → sits between engine rows; editor requested
    await act(async () => { onUpdate!(update(3, 20, 'third')); await wait(30); });
    addTextResult = { ...update(1001, 5, ''), id: 'note-x', source: 'note', kind: 'note', image_file: null, confidence: 1, duration: 0 };
    let newId = null as string | null;
    await act(async () => { newId = await ctx!.addTextNote(); });
    expect(newId).toBe('note-x');
    expect(ctx!.pendingEditId).toBe('note-x');
    expect(ctx!.transcripts.map(t => t.id)).toEqual([firstId, 'note-x', ctx!.transcripts[2].id]);
    expect(ctx!.transcripts[1].kind).toBe('note');
    expect(idbCalls.some(c => c[0] === 'save' && c[2]?.kind === 'note')).toBe(true);
    await act(async () => { ctx!.clearPendingEdit(); });
    expect(ctx!.pendingEditId).toBeNull();

    // clipboard errors become friendly toasts, nothing inserted
    const before = ctx!.transcripts.length;
    await act(async () => { expect(await ctx!.addClipboardNote()).toBeNull(); });
    expect(ctx!.transcripts.length).toBe(before);
    expect(toasts).toContain('Nothing to paste');

    // clearing resets tombstones
    await act(async () => { ctx!.clearTranscripts(); });
    await act(async () => { onUpdate!(update(2, 10, 'second, new recording')); await wait(30); });
    expect(ctx!.transcripts.map(t => t.text)).toEqual(['second, new recording']);
  } finally {
    console.warn = warn;
    await act(async () => { view!.unmount(); });
  }
});
