/**
 * Pure helpers for the Home transcript list with live notes
 * (ordering, merging, tombstones, copy formatting, save payloads).
 * Kept free of React/Tauri so they can be unit tested.
 */

import { LiveNote, Transcript, TranscriptKind, TranscriptSegmentData } from '@/types';

/** Kind of a row, defaulting to 'transcript' */
export function kindOf(t: { kind?: TranscriptKind | null }): TranscriptKind {
  return t.kind === 'note' || t.kind === 'image' ? t.kind : 'transcript';
}

/** Chronological sort key: recording-relative start (chunk_start_time == audio_start_time) */
function startKey(t: Transcript): number {
  const v = t.chunk_start_time ?? t.audio_start_time;
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * Chronological order for all kinds: start time, then sequence_id.
 * Engine segments and notes share the recording clock, and note sequence_ids never
 * collide with engine ones, so this is a total order in practice. Array.sort is
 * stable, so exact ties keep their previous relative order.
 */
export function compareTranscripts(a: Transcript, b: Transcript): number {
  const diff = startKey(a) - startKey(b);
  if (diff !== 0) return diff;
  return (a.sequence_id ?? 0) - (b.sequence_id ?? 0);
}

/** Returns a new, chronologically sorted array */
export function sortTranscripts(list: Transcript[]): Transcript[] {
  return [...list].sort(compareTranscripts);
}

/** Drop rows whose sequence_id has been deleted by the user */
export function filterTombstoned<T extends { sequence_id?: number }>(
  list: T[],
  tombstones: ReadonlySet<number>
): T[] {
  if (tombstones.size === 0) return list;
  return list.filter(t => t.sequence_id === undefined || !tombstones.has(t.sequence_id));
}

/**
 * Merge incoming rows into the current list.
 * - Rows whose sequence_id is tombstoned are dropped (deleted rows never come back).
 * - Rows whose sequence_id already exists are dropped: the existing row wins, so a
 *   user-edited row is never overwritten by a later engine update with the same id.
 * - Rows without a sequence_id are dropped (matches the previous behaviour).
 * Returns `prev` itself when nothing was added (lets React bail out).
 */
export function mergeTranscripts(
  prev: Transcript[],
  incoming: Transcript[],
  tombstones: ReadonlySet<number>
): Transcript[] {
  const seen = new Set<number>();
  for (const t of prev) {
    if (t.sequence_id !== undefined) seen.add(t.sequence_id);
  }
  const unique: Transcript[] = [];
  for (const t of incoming) {
    if (t.sequence_id === undefined) continue;
    if (tombstones.has(t.sequence_id)) continue;
    if (seen.has(t.sequence_id)) continue;
    seen.add(t.sequence_id);
    unique.push(t);
  }
  if (unique.length === 0) return prev;
  return [...prev, ...unique].sort(compareTranscripts);
}

/** Replace the text of one row (marks it edited). Returns prev if id is unknown or text unchanged. */
export function updateTranscriptTextInList(prev: Transcript[], id: string, text: string): Transcript[] {
  const index = prev.findIndex(t => t.id === id);
  if (index < 0) return prev;
  const current = prev[index];
  if (current.text === text && current.edited) return prev;
  const next = [...prev];
  next[index] = { ...current, text, edited: true };
  return next;
}

/** Remove one row by id. Returns prev if id is unknown. */
export function removeTranscriptFromList(prev: Transcript[], id: string): Transcript[] {
  const next = prev.filter(t => t.id !== id);
  return next.length === prev.length ? prev : next;
}

/** Convert a LiveNote returned by note_add_* into a list row */
export function liveNoteToTranscript(note: LiveNote): Transcript {
  return {
    id: note.id,
    text: note.text ?? '',
    timestamp: note.timestamp,
    sequence_id: note.sequence_id,
    chunk_start_time: note.chunk_start_time ?? note.audio_start_time,
    is_partial: false,
    confidence: note.confidence,
    audio_start_time: note.audio_start_time,
    audio_end_time: note.audio_end_time,
    duration: note.duration,
    kind: kindOf(note),
    image_file: note.image_file ?? null,
  };
}

/** Convert a `get_transcript_history` segment into a list row */
export function historySegmentToTranscript(segment: any): Transcript {
  const kind = kindOf(segment);
  return {
    id: segment.id,
    text: segment.text ?? '',
    timestamp: segment.display_time, // Use display_time for UI
    sequence_id: segment.sequence_id,
    chunk_start_time: segment.audio_start_time,
    is_partial: false, // History segments are always final
    confidence: segment.confidence,
    audio_start_time: segment.audio_start_time,
    audio_end_time: segment.audio_end_time,
    duration: segment.duration,
    ...(kind !== 'transcript' ? { kind } : {}),
    ...(segment.image_file ? { image_file: segment.image_file } : {}),
    ...(segment.edited === true ? { edited: true } : {}),
  };
}

/** Convert a context row into the shape the virtualized list renders */
export function transcriptToSegment(t: Transcript): TranscriptSegmentData {
  return {
    id: t.id,
    timestamp: t.audio_start_time ?? 0,
    endTime: t.audio_end_time,
    text: t.text,
    confidence: t.confidence,
    kind: kindOf(t),
    imageFile: t.image_file ?? null,
    sequenceId: t.sequence_id,
    edited: t.edited,
  };
}

/** Recording-relative time as [MM:SS] */
export function formatRecordingTime(seconds: number | undefined): string {
  if (seconds === undefined || seconds === null || !Number.isFinite(seconds)) return '[--:--]';
  const totalSecs = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `[${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}]`;
}

/** One copy-to-clipboard line per row */
export function formatTranscriptLine(t: Transcript): string {
  const time = formatRecordingTime(t.audio_start_time);
  const kind = kindOf(t);
  const text = (t.text ?? '').trim();
  if (kind === 'note') return `${time} [Note] ${text}`;
  if (kind === 'image') return text ? `${time} [Image] ${text}` : `${time} [Image]`;
  return `${time} ${t.text}`;
}

export function formatTranscriptForCopy(transcripts: Transcript[]): string {
  return transcripts.map(formatTranscriptLine).join('\n');
}

/** Item shape sent to api_save_transcript */
export type SavableTranscript = Transcript & { kind: TranscriptKind };

/**
 * Rows to persist at stop: drops blank `note` rows, makes `kind` / `image_file`
 * explicit and sends `edited` only for user-edited rows (so they stay verbatim).
 */
export function prepareTranscriptsForSave(transcripts: Transcript[]): SavableTranscript[] {
  const out: SavableTranscript[] = [];
  for (const t of transcripts) {
    const kind = kindOf(t);
    if (kind === 'note' && (t.text ?? '').trim() === '') continue;
    const { edited, ...rest } = t;
    const item: SavableTranscript = { ...rest, kind };
    if (edited === true) item.edited = true;
    if (kind === 'image' && t.image_file) item.image_file = t.image_file;
    else delete item.image_file;
    out.push(item);
  }
  return out;
}

/** Texts used for language detection / word counts: skips blank rows (e.g. uncaptioned images) */
export function transcriptTextsForAnalysis(transcripts: Transcript[]): string[] {
  return transcripts
    .map(t => (t.text ?? '').trim())
    .filter(text => text.length > 0);
}

export interface MeetingStats {
  durationSeconds: number;
  wordCount: number;
  wordsPerMinute: number;
}

/** Duration (latest end time), word count and WPM; safe for notes with duration 0 */
export function computeMeetingStats(transcripts: Transcript[]): MeetingStats {
  let durationSeconds = 0;
  for (const t of transcripts) {
    const end = t.audio_end_time ?? t.audio_start_time;
    if (typeof end === 'number' && Number.isFinite(end) && end > durationSeconds) {
      durationSeconds = end;
    }
  }
  const wordCount = transcriptTextsForAnalysis(transcripts)
    .map(text => text.split(/\s+/).filter(Boolean).length)
    .reduce((a, b) => a + b, 0);
  const wordsPerMinute = durationSeconds > 0 ? wordCount / (durationSeconds / 60) : 0;
  return { durationSeconds, wordCount, wordsPerMinute };
}

export type EditCommitAction =
  | { action: 'noop' }
  | { action: 'save'; text: string }
  | { action: 'delete' };

/**
 * Decide what committing the inline editor does.
 * - unchanged → noop
 * - note + empty → delete (silently)
 * - transcript + empty → noop (previous text is kept; deletion uses the trash icon)
 * - image + empty → save '' (caption removed) unless it was already empty
 */
export function resolveEditCommit(
  kind: TranscriptKind | undefined,
  original: string,
  next: string
): EditCommitAction {
  const value = next.trim();
  const k = kind ?? 'transcript';
  if (value === '') {
    if (k === 'note') return { action: 'delete' };
    if (k === 'image') return original.trim() === '' ? { action: 'noop' } : { action: 'save', text: '' };
    return { action: 'noop' };
  }
  if (value === original.trim()) return { action: 'noop' };
  return { action: 'save', text: value };
}

/** Remove filler words and collapse whitespace (engine output only) */
export function cleanStopWords(text: string): string {
  const stopWords = ['uh', 'um', 'er', 'ah', 'hmm', 'hm', 'eh', 'oh'];

  let cleanedText = text;
  stopWords.forEach(word => {
    const pattern = new RegExp(`\\b${word}\\b[,\\s]*`, 'gi');
    cleanedText = cleanedText.replace(pattern, ' ');
  });

  return cleanedText.replace(/\s+/g, ' ').trim();
}

/**
 * Text a row shows (and the editor is prefilled with).
 * Engine rows get filler-word cleanup unless the user edited them; notes and
 * image captions are shown verbatim. Returns '' for blank rows (callers render
 * their own placeholder, e.g. "[Silence]").
 */
export function segmentDisplayText(
  text: string,
  kind: TranscriptKind | undefined,
  edited: boolean | undefined
): string {
  if ((kind ?? 'transcript') !== 'transcript' || edited) return text;
  return cleanStopWords(text) || text.trim();
}

/**
 * Commit an open inline editor (InlineTextEditor commits on blur), then yield a macrotask
 * so the list's follow-up work (closing the editor, unmount commit) can land. The commit
 * itself updates `transcriptsRef` synchronously (TranscriptContext's setter).
 */
export async function commitOpenInlineEditor(): Promise<void> {
  if (typeof document !== 'undefined') {
    const active = document.activeElement as HTMLElement | null;
    if (active?.tagName === 'TEXTAREA') active.blur?.();
  }
  await new Promise(resolve => setTimeout(resolve, 0));
}
