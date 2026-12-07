/**
 * Pure helpers for crash recovery: IndexedDB rows → chronological list and save items.
 * Handles live notes (kind `note` / `image`, edited text). No React/Tauri imports.
 */

import { Transcript } from '@/types';
import { compareTranscripts, kindOf } from './liveNotes';

/** Minimal shape of an IndexedDB row (see StoredTranscript in indexedDBService) */
export interface StoredTranscriptLike {
  id?: number | string;
  text?: string;
  timestamp?: string;
  confidence?: number;
  sequenceId?: number;
  sequence_id?: number;
  chunk_start_time?: number;
  audio_start_time?: number;
  audio_end_time?: number;
  duration?: number;
  is_partial?: boolean;
  kind?: string | null;
  image_file?: string | null;
  edited?: boolean;
  [key: string]: any;
}

function seqOf(t: StoredTranscriptLike): number | undefined {
  const v = t.sequence_id ?? t.sequenceId;
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function finiteOrUndefined(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/**
 * Stored row → Transcript (keeps the stored — possibly user-edited — text, `kind`,
 * `image_file`, `edited`). `index` is the fallback sequence id for very old rows without one.
 */
export function storedToTranscript(t: StoredTranscriptLike, index: number): Transcript {
  const kind = kindOf({ kind: t.kind as Transcript['kind'] });
  const audioStart = finiteOrUndefined(t.audio_start_time);
  const item: Transcript = {
    id: t.id !== undefined && t.id !== null ? t.id.toString() : `${Date.now()}-${index}`,
    text: t.text ?? '',
    timestamp: t.timestamp ?? '',
    sequence_id: seqOf(t) ?? index,
    chunk_start_time: finiteOrUndefined(t.chunk_start_time) ?? audioStart,
    is_partial: t.is_partial || false,
    confidence: t.confidence,
    audio_start_time: audioStart,
    audio_end_time: finiteOrUndefined(t.audio_end_time),
    duration: finiteOrUndefined(t.duration),
    kind,
  };
  if (kind === 'image' && t.image_file) item.image_file = t.image_file;
  if (t.edited === true) item.edited = true;
  return item;
}

/** Chronological order (recording time, then sequence id) for stored rows */
export function sortStoredTranscripts<T extends StoredTranscriptLike>(rows: T[]): T[] {
  return rows
    .map((row, index) => ({ row, key: storedToTranscript(row, index) }))
    .sort((a, b) => compareTranscripts(a.key, b.key))
    .map(entry => entry.row);
}

/** Stored rows → chronologically ordered Transcript items for storageService.saveMeeting */
export function storedTranscriptsForSave(rows: StoredTranscriptLike[]): Transcript[] {
  return rows.map(storedToTranscript).sort(compareTranscripts);
}

/** One preview line body for the recovery dialog */
export function recoveryPreviewText(t: StoredTranscriptLike): string {
  const kind = kindOf({ kind: t.kind as Transcript['kind'] });
  const text = (t.text ?? '').trim();
  if (kind === 'note') return text ? `[Note] ${text}` : '[Note]';
  if (kind === 'image') return text ? `[Image] ${text}` : '[Image]';
  return t.text ?? '';
}
