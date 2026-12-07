'use client';

import React, { createContext, useContext, useState, useEffect, useRef, useCallback, ReactNode, MutableRefObject } from 'react';
import { LiveNote, Transcript, TranscriptUpdate } from '@/types';
import { toast } from 'sonner';
import { useRecordingState } from './RecordingStateContext';
import { transcriptService } from '@/services/transcriptService';
import { recordingService } from '@/services/recordingService';
import { indexedDBService } from '@/services/indexedDBService';
import { noteService, parseNoteError } from '@/services/noteService';
import {
  compareTranscripts,
  filterTombstoned,
  formatTranscriptForCopy,
  historySegmentToTranscript,
  liveNoteToTranscript,
  mergeTranscripts,
  removeTranscriptFromList,
  sortTranscripts,
  updateTranscriptTextInList,
} from '@/lib/liveNotes';

interface TranscriptContextType {
  transcripts: Transcript[];
  transcriptsRef: MutableRefObject<Transcript[]>
  addTranscript: (update: TranscriptUpdate) => void;
  copyTranscript: () => void;
  flushBuffer: () => void;
  transcriptContainerRef: React.RefObject<HTMLDivElement>;
  meetingTitle: string;
  setMeetingTitle: (title: string) => void;
  clearTranscripts: () => void;
  currentMeetingId: string | null;
  markMeetingAsSaved: () => Promise<void>;

  // Live notes
  /** Replace a row's text (marks it edited; mirrored to backend + IndexedDB, fire-and-forget) */
  updateTranscriptText: (id: string, text: string) => void;
  /** Remove a row; its sequence_id is tombstoned so engine updates cannot resurrect it */
  deleteTranscript: (id: string) => void;
  /** Create an empty text note at the current recording time; returns its id (editor opens via pendingEditId) */
  addTextNote: () => Promise<string | null>;
  /** Create a picture note from the clipboard (or a text note if the clipboard holds text) */
  addClipboardNote: () => Promise<Transcript | null>;
  /** Row id whose inline editor should be opened (set by addTextNote) */
  pendingEditId: string | null;
  /** Acknowledge pendingEditId once the editor has been opened */
  clearPendingEdit: () => void;
  /** The list reports whether an inline editor is open (suppresses container auto-scroll) */
  setTranscriptEditing: (editing: boolean) => void;
}

const TranscriptContext = createContext<TranscriptContextType | undefined>(undefined);

export function TranscriptProvider({ children }: { children: ReactNode }) {
  const [transcripts, setTranscriptsState] = useState<Transcript[]>([]);
  const [meetingTitle, setMeetingTitle] = useState('+ New Call');
  const [currentMeetingId, setCurrentMeetingId] = useState<string | null>(null);

  // Recording state context - provides backend-synced state
  const recordingState = useRecordingState();

  // Refs for transcript management
  const transcriptsRef = useRef<Transcript[]>(transcripts);
  const isUserAtBottomRef = useRef<boolean>(true);
  const transcriptContainerRef = useRef<HTMLDivElement>(null);
  const finalFlushRef = useRef<(() => void) | null>(null);
  // sequence_ids deleted by the user in this recording (never re-added)
  const tombstonesRef = useRef<Set<number>>(new Set());
  // True while an inline editor is open in the list
  const isEditingRef = useRef<boolean>(false);
  const [pendingEditId, setPendingEditId] = useState<string | null>(null);
  // Latest meeting id for async callbacks
  const currentMeetingIdRef = useRef<string | null>(currentMeetingId);
  currentMeetingIdRef.current = currentMeetingId;

  // All writes go through this wrapper, which computes the next list from the ref and
  // updates the ref synchronously: readers of `transcriptsRef` (e.g. the save snapshot at
  // stop, taken right after the open editor committed) always see the latest rows, without
  // waiting for a render/effect.
  const setTranscripts = useCallback((update: Transcript[] | ((prev: Transcript[]) => Transcript[])) => {
    const next = typeof update === 'function' ? update(transcriptsRef.current) : update;
    if (next === transcriptsRef.current) return;
    transcriptsRef.current = next;
    setTranscriptsState(next);
  }, []);

  // Smart auto-scroll: Track user scroll position
  useEffect(() => {
    const handleScroll = () => {
      const container = transcriptContainerRef.current;
      if (!container) return;

      const { scrollTop, scrollHeight, clientHeight } = container;
      const isAtBottom = scrollTop + clientHeight >= scrollHeight - 10; // 10px tolerance
      isUserAtBottomRef.current = isAtBottom;
    };

    const container = transcriptContainerRef.current;
    if (container) {
      container.addEventListener('scroll', handleScroll);
      return () => container.removeEventListener('scroll', handleScroll);
    }
  }, []);

  // Auto-scroll when transcripts change (only if user is at bottom)
  useEffect(() => {
    // Only auto-scroll if user was at the bottom before new content.
    // Never move the viewport while an inline editor is open (edits also change `transcripts`).
    if (isUserAtBottomRef.current && !isEditingRef.current && transcriptContainerRef.current) {
      // Wait for Framer Motion animation to complete (150ms) before scrolling
      // This ensures scrollHeight includes the full rendered height of the new transcript
      const scrollTimeout = setTimeout(() => {
        const container = transcriptContainerRef.current;
        if (container && !isEditingRef.current) {
          container.scrollTo({
            top: container.scrollHeight,
            behavior: 'smooth'
          });
        }
      }, 150); // Match Framer Motion transition duration

      return () => clearTimeout(scrollTimeout);
    }
  }, [transcripts]);

  // Initialize IndexedDB and listen for recording-started/stopped events
  useEffect(() => {
    let unlistenRecordingStarted: (() => void) | undefined;
    let unlistenRecordingStopped: (() => void) | undefined;

    const setupRecordingListeners = async () => {
      try {
        // Initialize IndexedDB
        await indexedDBService.init();

        // Listen for recording-started event
        unlistenRecordingStarted = await recordingService.onRecordingStarted(async () => {
          try {
            // Generate unique meeting ID
            const meetingId = `meeting-${Date.now()}`;
            setCurrentMeetingId(meetingId);
            // New recording: forget deletions/pending edits of the previous one
            tombstonesRef.current = new Set();
            setPendingEditId(null);

            // Store in sessionStorage as fallback for markMeetingAsSaved
            sessionStorage.setItem('indexeddb_current_meeting_id', meetingId);
            console.log('[Recording Started] 💾 IndexedDB meeting ID stored:', meetingId);

            // Get meeting name
            const meetingName = await recordingService.getRecordingMeetingName();

            // Use a better fallback that matches the backend's naming pattern
            const effectiveTitle = meetingName || `Meeting ${new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-')}`;

            // Initialize meeting metadata in IndexedDB
            await indexedDBService.saveMeetingMetadata({
              meetingId,
              title: effectiveTitle,
              startTime: Date.now(),
              lastUpdated: Date.now(),
              transcriptCount: 0,
              savedToSQLite: false,
              folderPath: undefined // Will update shortly
            });

            // Synchronize meeting title to state (fixes tray stop title issue)
            setMeetingTitle(effectiveTitle);

            // Fetch folder path from backend and update metadata
            // This ensures folder path is persisted even if app crashes
            try {
              const { invoke } = await import('@tauri-apps/api/core');
              const folderPath = await invoke<string>('get_meeting_folder_path');
              if (folderPath) {
                const metadata = await indexedDBService.getMeetingMetadata(meetingId);
                if (metadata) {
                  metadata.folderPath = folderPath;
                  await indexedDBService.saveMeetingMetadata(metadata);
                }
              }
            } catch (error) {
              // Non-fatal - will be set on stop if recording completes normally
            }
          } catch (error) {
            console.error('Failed to initialize meeting in IndexedDB:', error);
          }
        });

        // Listen for recording-stopped event
        unlistenRecordingStopped = await recordingService.onRecordingStopped(async (payload) => {
          try {
            if (currentMeetingId) {
              // Update folder path in IndexedDB
              const metadata = await indexedDBService.getMeetingMetadata(currentMeetingId);

              if (metadata && payload.folder_path) {
                metadata.folderPath = payload.folder_path;
                await indexedDBService.saveMeetingMetadata(metadata);
              }
            }
          } catch (error) {
            console.error('Failed to update meeting metadata on stop:', error);
          }
        });
      } catch (error) {
        console.error('Failed to setup recording listeners:', error);
      }
    };

    setupRecordingListeners();

    return () => {
      if (unlistenRecordingStarted) {
        unlistenRecordingStarted();
        console.log('🧹 Recording started listener cleaned up');
      }
      if (unlistenRecordingStopped) {
        unlistenRecordingStopped();
        console.log('🧹 Recording stopped listener cleaned up');
      }
    };
  }, [currentMeetingId]);

  // Main transcript buffering logic with sequence_id ordering
  useEffect(() => {
    let unlistenFn: (() => void) | undefined;
    let transcriptCounter = 0;
    let transcriptBuffer = new Map<number, Transcript>();
    let lastProcessedSequence = 0;
    let processingTimer: NodeJS.Timeout | undefined;

    const processBufferedTranscripts = (forceFlush = false) => {
      const sortedTranscripts: Transcript[] = [];

      // Process all available sequential transcripts
      let nextSequence = lastProcessedSequence + 1;
      while (transcriptBuffer.has(nextSequence)) {
        const bufferedTranscript = transcriptBuffer.get(nextSequence)!;
        sortedTranscripts.push(bufferedTranscript);
        transcriptBuffer.delete(nextSequence);
        lastProcessedSequence = nextSequence;
        nextSequence++;
      }

      // Add any buffered transcripts that might be out of order
      const now = Date.now();
      const staleThreshold = 100;  // 100ms safety net only (serial workers = sequential order)
      const recentThreshold = 0;    // Show immediately - no delay needed with serial processing
      const staleTranscripts: Transcript[] = [];
      const recentTranscripts: Transcript[] = [];
      const forceFlushTranscripts: Transcript[] = [];

      for (const [sequenceId, transcript] of transcriptBuffer.entries()) {
        if (forceFlush) {
          // Force flush mode: process ALL remaining transcripts regardless of timing
          forceFlushTranscripts.push(transcript);
          transcriptBuffer.delete(sequenceId);
          console.log(`Force flush: processing transcript with sequence_id ${sequenceId}`);
        } else {
          const transcriptAge = now - parseInt(transcript.id.split('-')[0]);
          if (transcriptAge > staleThreshold) {
            // Process stale transcripts (>100ms old - safety net)
            staleTranscripts.push(transcript);
            transcriptBuffer.delete(sequenceId);
          } else if (transcriptAge >= recentThreshold) {
            // Process immediately (0ms threshold with serial workers)
            recentTranscripts.push(transcript);
            transcriptBuffer.delete(sequenceId);
            console.log(`Processing transcript with sequence_id ${sequenceId}, age: ${transcriptAge}ms`);
          }
        }
      }

      // Sort both stale and recent transcripts by start time, then by sequence_id
      const sortedStaleTranscripts = staleTranscripts.sort(compareTranscripts);
      const sortedRecentTranscripts = recentTranscripts.sort(compareTranscripts);
      const sortedForceFlushTranscripts = forceFlushTranscripts.sort(compareTranscripts);

      const allNewTranscripts = [...sortedTranscripts, ...sortedRecentTranscripts, ...sortedStaleTranscripts, ...sortedForceFlushTranscripts];

      if (allNewTranscripts.length > 0) {
        // mergeTranscripts: drops tombstoned (user-deleted) sequence_ids, keeps the EXISTING
        // row for duplicate sequence_ids (so user edits are never overwritten by a later
        // engine update), then sorts chronologically together with notes.
        setTranscripts(prev => mergeTranscripts(prev, allNewTranscripts, tombstonesRef.current));

        // Log the processing summary
        const logMessage = forceFlush
          ? `Force flush processed ${allNewTranscripts.length} transcripts (${sortedTranscripts.length} sequential, ${forceFlushTranscripts.length} forced)`
          : `Processed ${allNewTranscripts.length} transcripts (${sortedTranscripts.length} sequential, ${recentTranscripts.length} recent, ${staleTranscripts.length} stale)`;
        console.log(logMessage);
      }
    };

    // Assign final flush function to ref for external access
    finalFlushRef.current = () => processBufferedTranscripts(true);

    const setupListener = async () => {
      try {
        console.log('🔥 Setting up MAIN transcript listener during component initialization...');
        unlistenFn = await transcriptService.onTranscriptUpdate((update) => {
          const now = Date.now();
          console.log('🎯 MAIN LISTENER: Received transcript update:', {
            sequence_id: update.sequence_id,
            text: update.text.substring(0, 50) + '...',
            timestamp: update.timestamp,
            is_partial: update.is_partial,
            received_at: new Date(now).toISOString(),
            buffer_size_before: transcriptBuffer.size
          });

          // Ignore segments the user already deleted
          if (tombstonesRef.current.has(update.sequence_id)) {
            console.log('🚫 MAIN LISTENER: sequence_id was deleted by the user, skipping:', update.sequence_id);
            return;
          }

          // Check for duplicate sequence_id before processing
          if (transcriptBuffer.has(update.sequence_id)) {
            console.log('🚫 MAIN LISTENER: Duplicate sequence_id, skipping buffer:', update.sequence_id);
            return;
          }

          // Create transcript for buffer with NEW timestamp fields
          const newTranscript: Transcript = {
            id: `${Date.now()}-${transcriptCounter++}`,
            text: update.text,
            timestamp: update.timestamp,
            sequence_id: update.sequence_id,
            chunk_start_time: update.chunk_start_time,
            is_partial: update.is_partial,
            confidence: update.confidence,
            // NEW: Recording-relative timestamps for playback sync
            audio_start_time: update.audio_start_time,
            audio_end_time: update.audio_end_time,
            duration: update.duration,
            ...(update.kind === 'note' || update.kind === 'image' ? { kind: update.kind } : {}),
            ...(update.image_file ? { image_file: update.image_file } : {}),
          };

          // Add to buffer
          transcriptBuffer.set(update.sequence_id, newTranscript);
          console.log(`✅ MAIN LISTENER: Buffered transcript with sequence_id ${update.sequence_id}. Buffer size: ${transcriptBuffer.size}, Last processed: ${lastProcessedSequence}`);

          // Save to IndexedDB (non-blocking)
          if (currentMeetingId) {
            indexedDBService.saveTranscript(currentMeetingId, update)
              .catch(err => console.warn('IndexedDB save failed:', err));
          }

          // Clear any existing timer and set a new one
          if (processingTimer) {
            clearTimeout(processingTimer);
          }

          // Process buffer with minimal delay for immediate UI updates (serial workers = sequential order)
          processingTimer = setTimeout(processBufferedTranscripts, 10);
        });
        console.log('✅ MAIN transcript listener setup complete');
      } catch (error) {
        console.error('❌ Failed to setup MAIN transcript listener:', error);
        alert('Failed to setup transcript listener. Check console for details.');
      }
    };

    setupListener();
    console.log('Started enhanced listener setup');

    return () => {
      console.log('🧹 CLEANUP: Cleaning up MAIN transcript listener...');
      if (processingTimer) {
        clearTimeout(processingTimer);
        console.log('🧹 CLEANUP: Cleared processing timer');
      }
      if (unlistenFn) {
        unlistenFn();
        console.log('🧹 CLEANUP: MAIN transcript listener cleaned up');
      }
    };
  }, [currentMeetingId]); // Add currentMeetingId dependency

  // Sync transcript history and meeting name from backend on reload
  // This fixes the issue where reloading during active recording causes state desync
  useEffect(() => {
    const syncFromBackend = async () => {
      // If recording is active and we have no local transcripts, sync from backend
      if (recordingState.isRecording && transcripts.length === 0) {
        try {
          console.log('[Reload Sync] Recording active after reload, syncing transcript history...');

          // Fetch transcript history from backend
          const history = await transcriptService.getTranscriptHistory();
          console.log(`[Reload Sync] Retrieved ${history.length} transcript segments from backend`);

          // Convert backend format to frontend Transcript format (incl. note kind / image file),
          // drop anything the user deleted, and order chronologically
          const formattedTranscripts: Transcript[] = sortTranscripts(
            filterTombstoned(history.map(historySegmentToTranscript), tombstonesRef.current)
          );

          // Merge rather than overwrite: anything that arrived meanwhile (edited rows,
          // notes) wins over the history copy with the same sequence_id
          setTranscripts(prev => prev.length === 0
            ? formattedTranscripts
            : mergeTranscripts(prev, formattedTranscripts, tombstonesRef.current));
          console.log('[Reload Sync] ✅ Transcript history synced successfully');

          // Fetch meeting name from backend
          const meetingName = await recordingService.getRecordingMeetingName();
          if (meetingName) {
            console.log('[Reload Sync] Retrieved meeting name:', meetingName);
            setMeetingTitle(meetingName);
            console.log('[Reload Sync] ✅ Meeting title synced successfully');
          }
        } catch (error) {
          console.error('[Reload Sync] Failed to sync from backend:', error);
        }
      }
    };

    syncFromBackend();
  }, [recordingState.isRecording]); // Run when recording state changes

  // Manual transcript update handler (for RecordingControls component)
  const addTranscript = useCallback((update: TranscriptUpdate) => {
    console.log('🎯 addTranscript called with:', {
      sequence_id: update.sequence_id,
      text: update.text.substring(0, 50) + '...',
      timestamp: update.timestamp,
      is_partial: update.is_partial
    });

    const newTranscript: Transcript = {
      id: update.sequence_id ? update.sequence_id.toString() : Date.now().toString(),
      text: update.text,
      timestamp: update.timestamp,
      sequence_id: update.sequence_id || 0,
      chunk_start_time: update.chunk_start_time,
      is_partial: update.is_partial,
      confidence: update.confidence,
      audio_start_time: update.audio_start_time,
      audio_end_time: update.audio_end_time,
      duration: update.duration,
    };

    setTranscripts(prev => {
      console.log('📊 Current transcripts count before update:', prev.length);

      // Check if this transcript already exists
      const exists = prev.some(
        t => t.text === update.text && t.timestamp === update.timestamp
      );
      if (exists) {
        console.log('🚫 Duplicate transcript detected, skipping:', update.text.substring(0, 30) + '...');
        return prev;
      }

      if (newTranscript.sequence_id !== undefined && tombstonesRef.current.has(newTranscript.sequence_id)) {
        return prev;
      }

      // Add new transcript and keep chronological order (same order as the main listener)
      const updated = [...prev, newTranscript];
      const sorted = updated.sort(compareTranscripts);

      console.log('✅ Added new transcript. New count:', sorted.length);
      console.log('📝 Latest transcript:', {
        id: newTranscript.id,
        text: newTranscript.text.substring(0, 30) + '...',
        sequence_id: newTranscript.sequence_id
      });

      return sorted;
    });
  }, []);

  // Copy transcript to clipboard with recording-relative timestamps
  const copyTranscript = useCallback(() => {
    // Recording-relative [MM:SS]; notes as "[Note] text", pictures as "[Image] caption"
    const fullTranscript = formatTranscriptForCopy(transcripts);
    navigator.clipboard.writeText(fullTranscript);

    toast.success("Transcript copied to clipboard");
  }, [transcripts]);

  // Force flush buffer (for final transcript processing)
  const flushBuffer = useCallback(() => {
    if (finalFlushRef.current) {
      console.log('🔄 Flushing transcript buffer...');
      finalFlushRef.current();
    }
  }, []);

  // Clear transcripts (used when starting new recording)
  const clearTranscripts = useCallback(() => {
    setTranscripts([]);
    tombstonesRef.current = new Set();
    setPendingEditId(null);
    // Don't clear currentMeetingId here - it will be set by recording-started event
  }, []);

  // Mark current meeting as saved in IndexedDB
  const markMeetingAsSaved = useCallback(async () => {
    // Try context state first, fallback to sessionStorage
    const meetingId = currentMeetingId || sessionStorage.getItem('indexeddb_current_meeting_id');

    if (!meetingId) {
      console.error('[IndexedDB] ❌ Cannot mark meeting as saved: No meeting ID available!');
      console.error('[IndexedDB] currentMeetingId:', currentMeetingId);
      console.error('[IndexedDB] sessionStorage:', sessionStorage.getItem('indexeddb_current_meeting_id'));
      return;
    }

    try {
      await indexedDBService.markMeetingSaved(meetingId);

      // Clear both sources
      setCurrentMeetingId(null);
      sessionStorage.removeItem('indexeddb_current_meeting_id');
    } catch (error) {
      console.error('[IndexedDB] ❌ Failed to mark meeting as saved:', error);
    }
  }, [currentMeetingId]);

  // ---------------------------------------------------------------------------
  // Live notes: edit / delete / add. Frontend state is authoritative for the final
  // save; backend + IndexedDB mirrors are fire-and-forget (warn, never roll back).
  // ---------------------------------------------------------------------------

  const updateTranscriptText = useCallback((id: string, text: string) => {
    const target = transcriptsRef.current.find(t => t.id === id);
    setTranscripts(prev => updateTranscriptTextInList(prev, id, text));
    if (!target || target.sequence_id === undefined) return;
    const sequenceId = target.sequence_id;

    noteService.updateNoteText(sequenceId, text)
      .catch(err => console.warn('[Live notes] note_update_text failed (UI keeps the edit):', err));

    const meetingId = currentMeetingIdRef.current;
    if (meetingId) {
      indexedDBService.updateTranscriptText(meetingId, sequenceId, text)
        .catch(err => console.warn('[Live notes] IndexedDB update failed:', err));
    }
  }, []);

  const deleteTranscript = useCallback((id: string) => {
    const target = transcriptsRef.current.find(t => t.id === id);
    if (target?.sequence_id !== undefined) {
      tombstonesRef.current.add(target.sequence_id);
    }
    setTranscripts(prev => removeTranscriptFromList(prev, id));
    setPendingEditId(prev => (prev === id ? null : prev));
    if (!target || target.sequence_id === undefined) return;
    const sequenceId = target.sequence_id;

    noteService.deleteNote(sequenceId, target.kind === 'image' ? target.image_file ?? null : null)
      .catch(err => console.warn('[Live notes] note_delete failed (UI keeps the delete):', err));

    const meetingId = currentMeetingIdRef.current;
    if (meetingId) {
      indexedDBService.deleteTranscriptBySequence(meetingId, sequenceId)
        .catch(err => console.warn('[Live notes] IndexedDB delete failed:', err));
    }
  }, []);

  const insertLiveNote = useCallback((note: LiveNote): Transcript => {
    const row = liveNoteToTranscript(note);
    // A re-used id would be invisible behind the dedup rule; tombstones are only for
    // engine/notes the user deleted, so make sure a fresh note is never blocked.
    if (row.sequence_id !== undefined) tombstonesRef.current.delete(row.sequence_id);
    setTranscripts(prev => mergeTranscripts(prev, [row], tombstonesRef.current));

    const meetingId = currentMeetingIdRef.current;
    if (meetingId) {
      indexedDBService.saveTranscript(meetingId, note)
        .catch(err => console.warn('[Live notes] IndexedDB save failed:', err));
    }
    return row;
  }, []);

  const showNoteError = useCallback((error: unknown, fallbackTitle: string) => {
    const { code, detail } = parseNoteError(error);
    switch (code) {
      case 'not_recording':
        toast.error('Notes can only be added while recording');
        break;
      case 'clipboard_empty':
        toast.info('Nothing to paste', {
          description: 'Copy a picture or some text first, then try again.',
        });
        break;
      case 'clipboard_unavailable':
        toast.error('Could not read the clipboard', detail ? { description: detail } : undefined);
        break;
      default:
        toast.error(fallbackTitle, detail ? { description: detail } : undefined);
    }
  }, []);

  const addTextNote = useCallback(async (): Promise<string | null> => {
    try {
      const note = await noteService.addTextNote('');
      const row = insertLiveNote(note);
      setPendingEditId(row.id);
      return row.id;
    } catch (error) {
      console.warn('[Live notes] note_add_text failed:', error);
      showNoteError(error, 'Could not add note');
      return null;
    }
  }, [insertLiveNote, showNoteError]);

  const addClipboardNote = useCallback(async (): Promise<Transcript | null> => {
    try {
      const note = await noteService.addNoteFromClipboard();
      return insertLiveNote(note);
    } catch (error) {
      console.warn('[Live notes] note_add_from_clipboard failed:', error);
      showNoteError(error, 'Could not add picture');
      return null;
    }
  }, [insertLiveNote, showNoteError]);

  const clearPendingEdit = useCallback(() => setPendingEditId(null), []);

  const setTranscriptEditing = useCallback((editing: boolean) => {
    isEditingRef.current = editing;
  }, []);

  const value: TranscriptContextType = {
    transcripts,
    transcriptsRef,
    addTranscript,
    copyTranscript,
    flushBuffer,
    transcriptContainerRef,
    meetingTitle,
    setMeetingTitle,
    clearTranscripts,
    currentMeetingId,
    markMeetingAsSaved,
    updateTranscriptText,
    deleteTranscript,
    addTextNote,
    addClipboardNote,
    pendingEditId,
    clearPendingEdit,
    setTranscriptEditing,
  };

  return (
    <TranscriptContext.Provider value={value}>
      {children}
    </TranscriptContext.Provider>
  );
}

export function useTranscripts() {
  const context = useContext(TranscriptContext);
  if (context === undefined) {
    throw new Error('useTranscripts must be used within a TranscriptProvider');
  }
  return context;
}
