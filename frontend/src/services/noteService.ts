/**
 * Note Service
 *
 * Thin wrappers around the live-note and audio-mute Tauri commands/events
 * (contract: LIVE_NOTES_PLAN.md). No UI logic here; callers decide how to
 * surface errors.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { LiveNote } from '@/types';

/** Payload of `get_audio_mute_state`, `set_*_muted` and the `audio-mute-changed` event */
export interface AudioMuteState {
  microphone_muted: boolean;
  system_muted: boolean;
}

/** Error codes the note commands reject with (prefix match for clipboard_unavailable) */
export type NoteErrorCode = 'not_recording' | 'clipboard_empty' | 'clipboard_unavailable' | 'unknown';

/** Validate an AudioMuteState-shaped value coming over IPC */
export function isAudioMuteState(value: unknown): value is AudioMuteState {
  return !!value
    && typeof (value as AudioMuteState).microphone_muted === 'boolean'
    && typeof (value as AudioMuteState).system_muted === 'boolean';
}

/** Map a rejected note command to an error code and optional detail */
export function parseNoteError(error: unknown): { code: NoteErrorCode; detail?: string } {
  const raw = typeof error === 'string'
    ? error
    : error instanceof Error
      ? error.message
      : String(error ?? '');
  const message = raw.trim();
  if (message === 'not_recording' || message.startsWith('not_recording')) return { code: 'not_recording' };
  if (message === 'clipboard_empty' || message.startsWith('clipboard_empty')) return { code: 'clipboard_empty' };
  if (message.startsWith('clipboard_unavailable')) {
    const detail = message.slice('clipboard_unavailable'.length).replace(/^[:\s]+/, '');
    return { code: 'clipboard_unavailable', detail: detail || undefined };
  }
  return { code: 'unknown', detail: message || undefined };
}

export class NoteService {
  /** Create a text note at the current recording time (text may be empty) */
  async addTextNote(text: string): Promise<LiveNote> {
    return invoke<LiveNote>('note_add_text', { text });
  }

  /** Create an image note (clipboard image) or text note (clipboard text) */
  async addNoteFromClipboard(): Promise<LiveNote> {
    return invoke<LiveNote>('note_add_from_clipboard');
  }

  /** Best-effort mirror of an edit into the recording saver */
  async updateNoteText(sequenceId: number, text: string): Promise<void> {
    await invoke('note_update_text', { sequenceId, text });
  }

  /** Best-effort mirror of a delete into the recording saver (+ image file removal) */
  async deleteNote(sequenceId: number, imageFile?: string | null): Promise<void> {
    await invoke('note_delete', { sequenceId, imageFile: imageFile ?? null });
  }

  // Audio mute

  async setMicrophoneMuted(muted: boolean): Promise<AudioMuteState> {
    return invoke<AudioMuteState>('set_microphone_muted', { muted });
  }

  async setSystemAudioMuted(muted: boolean): Promise<AudioMuteState> {
    return invoke<AudioMuteState>('set_system_audio_muted', { muted });
  }

  async getAudioMuteState(): Promise<AudioMuteState> {
    return invoke<AudioMuteState>('get_audio_mute_state');
  }

  async onAudioMuteChanged(callback: (state: AudioMuteState) => void): Promise<UnlistenFn> {
    return listen<AudioMuteState>('audio-mute-changed', (event) => {
      callback(event.payload);
    });
  }
}

export const noteService = new NoteService();
