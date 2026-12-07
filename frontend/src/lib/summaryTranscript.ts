/**
 * Pure text builders for saved meetings (meeting details): the transcript text sent to
 * `api_process_transcript`, and the copy-to-clipboard text.
 * Handles all row kinds (engine `transcript`, typed `note`, picture `image`).
 * Kept free of React/Tauri so they can be unit tested.
 */

import { Transcript } from '@/types';
import { kindOf } from './liveNotes';
import { isValidNoteImageFile } from './noteImageFile';

type TranscriptRow = Pick<Transcript, 'text' | 'timestamp' | 'audio_start_time' | 'kind' | 'image_file'>;

/**
 * Recording-relative time as [MM:SS]. Old rows without `audio_start_time` fall back to
 * their wall-clock `timestamp` (previous behaviour of the summary and copy builders).
 */
export function formatRowTime(seconds: number | null | undefined, fallbackTimestamp: string): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) {
    return fallbackTimestamp ?? '';
  }
  const totalSecs = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `[${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}]`;
}

/**
 * One line of the summary transcript, or null when the row carries nothing to summarise.
 * - engine row: `[MM:SS] <text>` (unchanged)
 * - typed note: `[MM:SS] [Note] <text>` (blank notes are skipped)
 * - picture note: `[MM:SS] [Image note: <file>] <caption>` (no trailing space without caption);
 *   with a missing/invalid file name: `[MM:SS] [Image] <caption>`, or skipped without caption.
 * The Rust summary code parses the `[Note]` / `[Image note: …]` markers.
 */
export function formatSummaryTranscriptLine(t: TranscriptRow): string | null {
  const time = formatRowTime(t.audio_start_time, t.timestamp);
  const kind = kindOf(t);
  const text = (t.text ?? '').trim();
  if (kind === 'note') {
    return text ? `${time} [Note] ${text}` : null;
  }
  if (kind === 'image') {
    if (isValidNoteImageFile(t.image_file)) {
      const marker = `${time} [Image note: ${t.image_file}]`;
      return text ? `${marker} ${text}` : marker;
    }
    return text ? `${time} [Image] ${text}` : null;
  }
  return `${time} ${t.text ?? ''}`;
}

/**
 * Human-language texts of the rows (for language detection): no markers, no file names,
 * no blank entries (e.g. uncaptioned pictures).
 */
export function summaryLanguageTexts(transcripts: TranscriptRow[]): string[] {
  const out: string[] = [];
  for (const t of transcripts) {
    const text = (t.text ?? '').trim();
    if (text) out.push(text);
  }
  return out;
}

export interface SummaryTranscriptPayload {
  transcriptText: string;
  transcriptTexts: string[];
}

export function buildSummaryTranscriptPayload(transcripts: TranscriptRow[]): SummaryTranscriptPayload {
  const lines: string[] = [];
  for (const t of transcripts) {
    const line = formatSummaryTranscriptLine(t);
    if (line !== null) lines.push(line);
  }
  return {
    transcriptText: lines.join('\n'),
    transcriptTexts: summaryLanguageTexts(transcripts),
  };
}

/**
 * One copy-to-clipboard line (markdown hard break "  " kept as before), or null for blank notes.
 * Typed notes: `[MM:SS] [Note] text`; pictures: `[MM:SS] [Image] caption` / `[MM:SS] [Image]`.
 */
export function formatCopyTranscriptLine(t: TranscriptRow): string | null {
  const time = formatRowTime(t.audio_start_time, t.timestamp);
  const kind = kindOf(t);
  const text = (t.text ?? '').trim();
  if (kind === 'note') return text ? `${time} [Note] ${text}  ` : null;
  if (kind === 'image') return text ? `${time} [Image] ${text}  ` : `${time} [Image]  `;
  return `${time} ${t.text ?? ''}  `;
}

export function formatTranscriptCopyText(transcripts: TranscriptRow[]): string {
  const lines: string[] = [];
  for (const t of transcripts) {
    const line = formatCopyTranscriptLine(t);
    if (line !== null) lines.push(line);
  }
  return lines.join('\n');
}

/** Words of the rows' own text (markers and file names are never counted; blank rows count 0) */
export function countTranscriptWords(transcripts: TranscriptRow[]): number {
  return summaryLanguageTexts(transcripts)
    .map(text => text.split(/\s+/).filter(Boolean).length)
    .reduce((a, b) => a + b, 0);
}
