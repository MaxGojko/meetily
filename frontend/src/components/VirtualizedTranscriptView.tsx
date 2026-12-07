'use client';

import { useCallback, useRef, useReducer, startTransition, useEffect, useLayoutEffect, useState, memo, KeyboardEvent as ReactKeyboardEvent } from "react";
import { defaultRangeExtractor, Range, useVirtualizer } from "@tanstack/react-virtual";
import { useAutoScroll } from "@/hooks/useAutoScroll";
import { useTranscriptStreaming } from "@/hooks/useTranscriptStreaming";
import { ConfidenceIndicator } from "./ConfidenceIndicator";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { RecordingStatusBar } from "./RecordingStatusBar";
import { motion, AnimatePresence } from "framer-motion";
import { StickyNote, Trash2 } from "lucide-react";
import { TranscriptKind, TranscriptSegmentData } from "@/types";
import { formatRecordingTime, resolveEditCommit, segmentDisplayText } from "@/lib/liveNotes";
import { InlineEditorDraft, InlineEditorRestore, InlineTextEditor } from "./notes/InlineTextEditor";
import { NoteImage } from "./notes/NoteImage";
import { DeleteNoteDialog, DeleteNoteTarget, ImagePreviewDialog } from "./notes/NoteDialogs";

export interface VirtualizedTranscriptViewProps {
    /** Transcript segments to display */
    segments: TranscriptSegmentData[];
    /** Whether recording is in progress */
    isRecording?: boolean;
    /** Whether recording is paused */
    isPaused?: boolean;
    /** Whether processing/finalizing transcription */
    isProcessing?: boolean;
    /** Whether stopping */
    isStopping?: boolean;
    /** Enable streaming effect for latest segment */
    enableStreaming?: boolean;
    /** Show confidence indicators */
    showConfidence?: boolean;
    /** Completely disable auto-scroll behavior (for meeting details page) */
    disableAutoScroll?: boolean;

    // Pagination props (infinite scroll)
    hasMore?: boolean;
    isLoadingMore?: boolean;
    totalCount?: number;
    loadedCount?: number;
    onLoadMore?: () => void;

    // Live-note editing (all optional; absent/false = read-only, as before)
    /** Allow click-to-edit and delete (with confirmation) on every row */
    editable?: boolean;
    /** Called with the new text when an edit is committed with a changed, non-empty value
     *  (or an empty caption for image rows) */
    onEditSegment?: (id: string, text: string) => void;
    /** Called after the user confirmed deletion, or when a `note` row is committed empty */
    onDeleteSegment?: (id: string) => void;
    /** Ask the list to open the editor for this row id (e.g. a freshly added note) */
    editRequestId?: string | null;
    /** Called once the request in `editRequestId` has been handled (opened or row missing) */
    onEditRequestHandled?: () => void;
    /** Reports the id of the row whose editor is open (null when closed) */
    onEditingChange?: (id: string | null) => void;
}

// Threshold for enabling virtualization (below this, use simple rendering)
const VIRTUALIZATION_THRESHOLD = 10;

/** In-progress text of an open editor, kept by the list so a remount does not lose it */
interface EditDraft {
    kind: TranscriptKind;
    /** Editor prefill the draft started from (decides noop/save/delete on commit) */
    original: string;
    value: string;
    selectionStart?: number;
    selectionEnd?: number;
    /** Set when the editor unmounted: whether it had focus then */
    hadFocus?: boolean;
    /** False between an editor unmount and the next mount of that row's editor */
    mounted: boolean;
}

interface TranscriptSegmentProps {
    id: string;
    timestamp: number;
    /** Text to show (may be the partially revealed streaming text) */
    text: string;
    /** Full text of the row (editor prefill) */
    fullText: string;
    confidence?: number;
    isStreaming: boolean;
    showConfidence: boolean;
    kind: TranscriptKind;
    imageFile?: string | null;
    edited?: boolean;
    editable: boolean;
    isEditing: boolean;
    onStartEdit?: (id: string) => void;
    onCommitEdit?: (id: string, kind: TranscriptKind, original: string, value: string) => void;
    onCancelEdit?: (id: string, kind: TranscriptKind, original: string) => void;
    onRequestDelete?: (id: string, kind: TranscriptKind, preview: string) => void;
    onOpenImage?: (imageFile: string) => void;
    /** Draft text kept by the list (seeds a remounted editor) */
    getDraft?: (id: string) => string | undefined;
    onDraftChange?: (id: string, kind: TranscriptKind, original: string, value: string) => void;
    onEditorUnmount?: (id: string, kind: TranscriptKind, original: string, draft: InlineEditorDraft) => void;
    getEditorRestore?: (id: string) => InlineEditorRestore | undefined;
}

// Memoized transcript segment component (all props are primitives or stable callbacks)
const TranscriptSegment = memo(function TranscriptSegment({
    id,
    timestamp,
    text,
    fullText,
    confidence,
    isStreaming,
    showConfidence,
    kind,
    imageFile,
    edited,
    editable,
    isEditing,
    onStartEdit,
    onCommitEdit,
    onCancelEdit,
    onRequestDelete,
    onOpenImage,
    getDraft,
    onDraftChange,
    onEditorUnmount,
    getEditorRestore,
}: TranscriptSegmentProps) {
    const shownText = segmentDisplayText(text, kind, edited);
    // Editor prefill: exactly what the row shows once fully revealed (never the partial streaming text)
    const editorValue = segmentDisplayText(fullText, kind, edited);
    const isNote = kind === 'note';
    const isImage = kind === 'image';

    const startEdit = () => {
        if (editable && !isEditing) onStartEdit?.(id);
    };
    const handleTextKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            startEdit();
        }
    };
    const editableTextProps = editable
        ? {
            role: 'button' as const,
            tabIndex: 0,
            title: 'Click to edit',
            'aria-label': isImage ? 'Edit caption' : 'Edit text',
            onClick: startEdit,
            onKeyDown: handleTextKeyDown,
        }
        : {};
    const editableTextClass = editable ? ' cursor-text rounded hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-200' : '';

    let body: React.ReactNode;
    if (isEditing) {
        body = (
            <InlineTextEditor
                initialValue={getDraft?.(id) ?? editorValue}
                placeholder={isImage ? 'Add a caption…' : isNote ? 'Write a note…' : undefined}
                ariaLabel={isImage ? 'Edit caption' : 'Edit text'}
                onCommit={(value) => onCommitEdit?.(id, kind, editorValue, value)}
                onCancel={() => onCancelEdit?.(id, kind, editorValue)}
                onDraftChange={(value) => onDraftChange?.(id, kind, editorValue, value)}
                onUnmountDraft={(draft) => onEditorUnmount?.(id, kind, editorValue, draft)}
                getRestore={() => getEditorRestore?.(id)}
            />
        );
    } else if (isImage) {
        body = shownText.trim() ? (
            <p {...editableTextProps} className={`text-sm text-gray-700 leading-relaxed whitespace-pre-wrap${editableTextClass}`}>{shownText}</p>
        ) : editable ? (
            <p {...editableTextProps} className={`text-sm italic text-gray-400${editableTextClass}`}>Add a caption…</p>
        ) : null;
    } else if (isNote) {
        body = shownText.trim() ? (
            <p {...editableTextProps} className={`text-base text-gray-800 leading-relaxed whitespace-pre-wrap${editableTextClass}`}>{shownText}</p>
        ) : (
            <p {...editableTextProps} className={`text-base italic text-gray-400${editableTextClass}`}>Empty note</p>
        );
    } else {
        const display = shownText || '[Silence]';
        const paragraph = (
            <p {...editableTextProps} className={`text-base text-gray-800 leading-relaxed${edited ? ' whitespace-pre-wrap' : ''}${editableTextClass}`}>{display}</p>
        );
        body = isStreaming ? (
            <div className="bg-gray-100 border border-gray-200 rounded-lg px-3 py-2">{paragraph}</div>
        ) : paragraph;
    }

    const content = isNote ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2">
            <div className="mb-0.5 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-amber-700">
                <StickyNote className="h-3 w-3" aria-hidden="true" />
                <span>Note</span>
            </div>
            {body}
        </div>
    ) : isImage ? (
        <div className="space-y-1">
            <NoteImage imageFile={imageFile} onOpen={onOpenImage} />
            {body}
        </div>
    ) : body;

    return (
        <div id={`segment-${id}`} className={`mb-3${editable ? ' group relative pr-8' : ''}`}>
            <div className="flex items-start gap-2">
                <Tooltip>
                    <TooltipTrigger>
                        <span className="text-xs text-gray-400 mt-1 flex-shrink-0 min-w-[50px]">
                            {formatRecordingTime(timestamp)}
                        </span>
                    </TooltipTrigger>
                    <TooltipContent>
                        {confidence !== undefined && showConfidence && (
                            <ConfidenceIndicator confidence={confidence} showIndicator={showConfidence} />
                        )}
                    </TooltipContent>
                </Tooltip>
                <div className="flex-1 min-w-0">
                    {content}
                </div>
            </div>
            {editable && (
                <button
                    type="button"
                    aria-label={isImage ? 'Delete picture note' : 'Delete note'}
                    title="Delete"
                    // Keep the editor's blur from racing the dialog: commit happens first, then the dialog opens
                    onClick={() => onRequestDelete?.(id, kind, isImage ? fullText : editorValue)}
                    className="absolute right-0 top-0 rounded p-1 text-gray-400 opacity-0 transition-opacity hover:bg-red-50 hover:text-red-600 focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-200 group-hover:opacity-100 group-focus-within:opacity-100"
                >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
            )}
        </div>
    );
});

export const VirtualizedTranscriptView: React.FC<VirtualizedTranscriptViewProps> = ({
    segments,
    isRecording = false,
    isPaused = false,
    isProcessing = false,
    isStopping = false,
    enableStreaming = false,
    showConfidence = true,
    disableAutoScroll = false,
    hasMore = false,
    isLoadingMore = false,
    totalCount = 0,
    loadedCount = 0,
    onLoadMore,
    editable = false,
    onEditSegment,
    onDeleteSegment,
    editRequestId = null,
    onEditRequestHandled,
    onEditingChange,
}) => {
    // Create scroll ref first - shared between virtualizer and auto-scroll hook
    const scrollRef = useRef<HTMLDivElement>(null);
    // Ref for infinite scroll trigger element
    const loadMoreTriggerRef = useRef<HTMLDivElement>(null);

    // Force re-render without flushSync (avoids React warning)
    const [, rerender] = useReducer((x: number) => x + 1, 0);

    // --- Live-note editing state -------------------------------------------------
    const [editingId, setEditingId] = useState<string | null>(null);
    const [deleteTarget, setDeleteTarget] = useState<DeleteNoteTarget | null>(null);
    const [previewImageFile, setPreviewImageFile] = useState<string | null>(null);

    // The open editor: only while editing is allowed and its row exists. Editing ends when
    // `editable` turns false or the row disappears (deleted elsewhere / list cleared); the
    // editor then commits what was typed (see the draft handling below).
    const editingIndex = editable && editingId !== null ? segments.findIndex(s => s.id === editingId) : -1;
    const activeEditingId = editingIndex >= 0 ? editingId : null;

    // Keep the row being edited rendered even when it is scrolled out of the virtual window
    const rangeExtractor = useCallback((range: Range) => {
        const indexes = defaultRangeExtractor(range);
        if (editingIndex >= 0 && editingIndex < range.count && !indexes.includes(editingIndex)) {
            indexes.push(editingIndex);
            indexes.sort((a, b) => a - b);
        }
        return indexes;
    }, [editingIndex]);

    // Setup virtualizer for efficient rendering of large lists
    const virtualizer = useVirtualizer({
        count: segments.length,
        getScrollElement: () => scrollRef.current,
        estimateSize: () => 60, // Estimated height per segment
        overscan: 10, // Render extra items above/below viewport
        rangeExtractor,
        onChange: () => {
            startTransition(() => {
                rerender();
            });
        },
    });

    useEffect(() => {
        if (editingId !== null && activeEditingId === null) setEditingId(null);
    }, [editingId, activeEditingId]);

    // Report editor open/close to the parent (used to suppress container auto-scroll)
    const onEditingChangeRef = useRef(onEditingChange);
    onEditingChangeRef.current = onEditingChange;
    useEffect(() => {
        onEditingChangeRef.current?.(activeEditingId);
    }, [activeEditingId]);
    useEffect(() => () => { onEditingChangeRef.current?.(null); }, []);

    // Latest callbacks in refs so row callbacks stay referentially stable (memoized rows)
    const onEditSegmentRef = useRef(onEditSegment);
    onEditSegmentRef.current = onEditSegment;
    const onDeleteSegmentRef = useRef(onDeleteSegment);
    onDeleteSegmentRef.current = onDeleteSegment;

    // Drafts of open editors (id → text, caret, focus). The editor reports every change and,
    // when it unmounts without commit/cancel, its final state. A row that is still the active
    // editing row after such an unmount is only being remounted (render-mode switch, virtual
    // window): the draft seeds the new editor, with focus/caret restored. Any draft whose row
    // is no longer the active editing row (editing ended: `editable` false, row deleted, list
    // cleared, list unmounted) is committed.
    const draftsRef = useRef(new Map<string, EditDraft>());
    const listUnmountedRef = useRef(false);

    const handleStartEdit = useCallback((id: string) => {
        setEditingId(id);
    }, []);

    const handleCommitEdit = useCallback((id: string, kind: TranscriptKind, original: string, value: string) => {
        draftsRef.current.delete(id);
        setEditingId(current => (current === id ? null : current));
        const result = resolveEditCommit(kind, original, value);
        if (result.action === 'save') {
            onEditSegmentRef.current?.(id, result.text);
        } else if (result.action === 'delete') {
            onDeleteSegmentRef.current?.(id);
        }
    }, []);

    const handleCancelEdit = useCallback((id: string, kind: TranscriptKind, original: string) => {
        draftsRef.current.delete(id);
        setEditingId(current => (current === id ? null : current));
        // An empty note that was never written is discarded silently
        if (kind === 'note' && original.trim() === '') {
            onDeleteSegmentRef.current?.(id);
        }
    }, []);

    const handleRequestDelete = useCallback((id: string, kind: TranscriptKind, preview: string) => {
        setDeleteTarget({ id, kind, preview });
    }, []);

    const handleConfirmDelete = useCallback((id: string) => {
        draftsRef.current.delete(id); // the user chose to delete the row: nothing to commit
        setDeleteTarget(null);
        setEditingId(current => (current === id ? null : current));
        onDeleteSegmentRef.current?.(id);
    }, []);

    const getDraft = useCallback((id: string) => draftsRef.current.get(id)?.value, []);

    const handleDraftChange = useCallback((id: string, kind: TranscriptKind, original: string, value: string) => {
        const existing = draftsRef.current.get(id);
        draftsRef.current.set(id, { ...existing, kind, original: existing?.original ?? original, value, mounted: true });
    }, []);

    const handleEditorUnmount = useCallback((id: string, kind: TranscriptKind, original: string, draft: InlineEditorDraft) => {
        const existing = draftsRef.current.get(id);
        const entry: EditDraft = {
            kind,
            original: existing?.original ?? original,
            value: draft.value,
            selectionStart: draft.selectionStart,
            selectionEnd: draft.selectionEnd,
            hadFocus: draft.hadFocus,
            mounted: false,
        };
        if (listUnmountedRef.current) {
            // The whole list is going away: editing has ended
            handleCommitEdit(id, entry.kind, entry.original, entry.value);
            return;
        }
        draftsRef.current.set(id, entry);
    }, [handleCommitEdit]);

    const getEditorRestore = useCallback((id: string): InlineEditorRestore | undefined => {
        const draft = draftsRef.current.get(id);
        if (!draft) return undefined;
        draft.mounted = true;
        if (draft.hadFocus === undefined) return undefined;
        return { focus: draft.hadFocus, selectionStart: draft.selectionStart, selectionEnd: draft.selectionEnd };
    }, []);

    // After every commit (editor unmounts have been reported by then): commit drafts whose
    // row is no longer being edited; keep the active row's draft for its remounted editor.
    useLayoutEffect(() => {
        for (const [id, draft] of draftsRef.current) {
            if (id !== activeEditingId) {
                handleCommitEdit(id, draft.kind, draft.original, draft.value);
            }
        }
    });

    // List unmount: commit drafts of editors that already unmounted; editors unmounting after
    // this cleanup commit directly (see handleEditorUnmount).
    useLayoutEffect(() => {
        listUnmountedRef.current = false;
        return () => {
            listUnmountedRef.current = true;
            for (const [id, draft] of draftsRef.current) {
                if (!draft.mounted) handleCommitEdit(id, draft.kind, draft.original, draft.value);
            }
        };
    }, [handleCommitEdit]);

    const handleCancelDelete = useCallback(() => setDeleteTarget(null), []);
    const handleOpenImage = useCallback((imageFile: string) => setPreviewImageFile(imageFile), []);
    const handleCloseImage = useCallback(() => setPreviewImageFile(null), []);

    // The dialog only stays open while its row still exists (e.g. an empty note that was
    // discarded on blur right before the trash click)
    const visibleDeleteTarget = deleteTarget && segments.some(s => s.id === deleteTarget.id) ? deleteTarget : null;

    // Custom hook for auto-scrolling (supports both virtualized and non-virtualized).
    // Suspended while an editor is open so the viewport never jumps away from it.
    useAutoScroll({
        scrollRef,
        segments,
        isRecording,
        isPaused,
        virtualizer,
        virtualizationThreshold: VIRTUALIZATION_THRESHOLD,
        disableAutoScroll: disableAutoScroll || activeEditingId !== null,
    });

    // Streaming text effect hook (typewriter animation for new transcripts)
    const { streamingSegmentId, getDisplayText } = useTranscriptStreaming(
        segments,
        isRecording,
        enableStreaming
    );

    // Infinite scroll: IntersectionObserver to trigger loading more
    useEffect(() => {
        if (!onLoadMore || !hasMore || isLoadingMore || isRecording || segments.length === 0) {
            return;
        }

        const triggerElement = loadMoreTriggerRef.current;
        if (!triggerElement) return;

        const observer = new IntersectionObserver(
            (entries) => {
                if (entries[0].isIntersecting && hasMore && !isLoadingMore) {
                    onLoadMore();
                }
            },
            {
                root: null,
                rootMargin: '100px',
                threshold: 0,
            }
        );

        observer.observe(triggerElement);

        return () => observer.disconnect();
    }, [hasMore, isLoadingMore, onLoadMore, isRecording, segments.length]);

    // Scroll-based fallback for fast scrolling
    useEffect(() => {
        if (!onLoadMore || !hasMore || isLoadingMore || isRecording) return;

        const scrollElement = scrollRef.current;
        if (!scrollElement) return;

        let ticking = false;

        const handleScroll = () => {
            if (ticking || isLoadingMore || !hasMore) return;

            ticking = true;
            requestAnimationFrame(() => {
                const { scrollTop, scrollHeight, clientHeight } = scrollElement;
                const scrollBottom = scrollHeight - scrollTop - clientHeight;

                // Trigger load when within 200px of bottom
                if (scrollBottom < 200 && hasMore && !isLoadingMore) {
                    onLoadMore();
                }
                ticking = false;
            });
        };

        scrollElement.addEventListener('scroll', handleScroll, { passive: true });
        return () => scrollElement.removeEventListener('scroll', handleScroll);
    }, [onLoadMore, hasMore, isLoadingMore, isRecording]);

    // Use simple rendering for small lists, virtualization for large lists. The mode is frozen
    // while an editor is open: switching renders a different element tree, which would remount it.
    const wantsVirtualization = segments.length >= VIRTUALIZATION_THRESHOLD;
    const renderModeRef = useRef(wantsVirtualization);
    if (activeEditingId === null) renderModeRef.current = wantsVirtualization;
    const useVirtualization = renderModeRef.current;

    // Parent asked to open the editor for a row (e.g. "Add note"): scroll it into view, open it
    const onEditRequestHandledRef = useRef(onEditRequestHandled);
    onEditRequestHandledRef.current = onEditRequestHandled;
    useEffect(() => {
        if (!editRequestId) return;
        const index = segments.findIndex(s => s.id === editRequestId);
        if (index < 0) return; // Row not rendered yet; retry when segments update
        if (editable) setEditingId(editRequestId);
        if (useVirtualization) {
            virtualizer.scrollToIndex(index, { align: "auto" });
        }
        const targetId = editRequestId;
        // After layout: bring the row into view inside whichever ancestor actually scrolls.
        // (Not cancelled on cleanup: handling the request clears editRequestId, which re-runs this effect.)
        requestAnimationFrame(() => {
            document.getElementById(`segment-${targetId}`)?.scrollIntoView({ block: "nearest" });
        });
        onEditRequestHandledRef.current?.();
    }, [editRequestId, segments, editable, useVirtualization, virtualizer]);

    const renderSegment = (segment: TranscriptSegmentData) => {
        const isEditing = activeEditingId === segment.id;
        return (
            <TranscriptSegment
                id={segment.id}
                timestamp={segment.timestamp}
                text={getDisplayText(segment)}
                fullText={segment.text}
                confidence={segment.confidence}
                isStreaming={streamingSegmentId === segment.id && !isEditing}
                showConfidence={showConfidence}
                kind={segment.kind ?? 'transcript'}
                imageFile={segment.imageFile}
                edited={segment.edited}
                editable={editable}
                isEditing={isEditing}
                onStartEdit={handleStartEdit}
                onCommitEdit={handleCommitEdit}
                onCancelEdit={handleCancelEdit}
                onRequestDelete={handleRequestDelete}
                onOpenImage={handleOpenImage}
                getDraft={getDraft}
                onDraftChange={handleDraftChange}
                onEditorUnmount={handleEditorUnmount}
                getEditorRestore={getEditorRestore}
            />
        );
    };

    return (
        <div ref={scrollRef} className="flex flex-col h-full overflow-y-auto px-4 py-2">
            {/* Recording Status Bar - Sticky at top, always visible when recording */}
            <AnimatePresence>
                {isRecording && (
                    <div className="sticky top-0 z-10 bg-white pb-2">
                        <RecordingStatusBar isPaused={isPaused} />
                    </div>
                )}
            </AnimatePresence>

            {/* Content - add padding when recording to prevent overlap */}
            <div className={isRecording ? 'pt-2' : ''}>
            {segments.length === 0 ? (
                // Empty state
                <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className="text-center text-gray-500 mt-8"
                >
                    {isRecording ? (
                        <>
                            <div className="flex items-center justify-center mb-3">
                                <div className={`w-3 h-3 rounded-full ${isPaused ? 'bg-orange-500' : 'bg-blue-500 animate-pulse'}`}></div>
                            </div>
                            <p className="text-sm text-gray-600">
                                {isPaused ? 'Recording paused' : 'Listening for speech...'}
                            </p>
                            <p className="text-xs mt-1 text-gray-400">
                                {isPaused ? 'Click resume to continue recording' : 'Speak to see live transcription'}
                            </p>
                        </>
                    ) : (
                        <>
                            <p className="text-lg font-semibold">Welcome to meetily!</p>
                            <p className="text-xs mt-1">Start recording to see live transcription</p>
                        </>
                    )}
                </motion.div>
            ) : useVirtualization ? (
                // Virtualized rendering for large lists
                <>
                    <div
                        style={{
                            height: virtualizer.getTotalSize(),
                            width: "100%",
                            position: "relative",
                        }}
                    >
                        {virtualizer.getVirtualItems().map((virtualRow) => {
                            const segment = segments[virtualRow.index];
                            if (!segment) return null;

                            return (
                                <div
                                    key={segment.id}
                                    data-index={virtualRow.index}
                                    ref={virtualizer.measureElement}
                                    style={{
                                        position: "absolute",
                                        top: 0,
                                        left: 0,
                                        width: "100%",
                                        transform: `translateY(${virtualRow.start}px)`,
                                    }}
                                >
                                    {renderSegment(segment)}
                                </div>
                            );
                        })}
                    </div>

                    {/* Infinite scroll trigger and loading indicator */}
                    {(hasMore || isLoadingMore) && !isRecording && segments.length > 0 && (
                        <div ref={loadMoreTriggerRef} className="flex justify-center items-center py-4 mt-2">
                            {isLoadingMore ? (
                                <div className="flex items-center gap-2 text-gray-500">
                                    <div className="w-4 h-4 border-2 border-gray-300 border-t-gray-600 rounded-full animate-spin" />
                                    <span className="text-sm">Loading more...</span>
                                </div>
                            ) : hasMore && totalCount > 0 ? (
                                <span className="text-sm text-gray-400">
                                    Showing {loadedCount} of {totalCount} segments
                                </span>
                            ) : null}
                        </div>
                    )}

                    {/* Listening indicator when recording */}
                    {!isStopping && isRecording && !isPaused && !isProcessing && segments.length > 0 && (
                        <motion.div
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            className="flex items-center gap-2 mt-4 text-gray-500"
                        >
                            <div className="w-2 h-2 bg-blue-500 rounded-full animate-pulse"></div>
                            <span className="text-sm">Listening...</span>
                        </motion.div>
                    )}
                </>
            ) : (
                // Simple rendering for small lists (better animations)
                <>
                    <div className="space-y-1">
                        {segments.map((segment) => {
                            return (
                                <motion.div
                                    key={segment.id}
                                    initial={{ opacity: 0, y: 5 }}
                                    animate={{ opacity: 1, y: 0 }}
                                    transition={{ duration: 0.15 }}
                                >
                                    {renderSegment(segment)}
                                </motion.div>
                            );
                        })}
                    </div>

                    {/* Infinite scroll trigger (for small lists that grow) */}
                    {(hasMore || isLoadingMore) && !isRecording && segments.length > 0 && (
                        <div ref={loadMoreTriggerRef} className="flex justify-center items-center py-4 mt-2">
                            {isLoadingMore ? (
                                <div className="flex items-center gap-2 text-gray-500">
                                    <div className="w-4 h-4 border-2 border-gray-300 border-t-gray-600 rounded-full animate-spin" />
                                    <span className="text-sm">Loading more...</span>
                                </div>
                            ) : hasMore && totalCount > 0 ? (
                                <span className="text-sm text-gray-400">
                                    Showing {loadedCount} of {totalCount} segments
                                </span>
                            ) : null}
                        </div>
                    )}

                    {/* Listening indicator when recording */}
                    {!isStopping && isRecording && !isPaused && !isProcessing && segments.length > 0 && (
                        <motion.div
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            className="flex items-center gap-2 mt-4 text-gray-500"
                        >
                            <div className="w-2 h-2 bg-blue-500 rounded-full animate-pulse"></div>
                            <span className="text-sm">Listening...</span>
                        </motion.div>
                    )}
                </>
            )}
            </div>

            {/* One dialog instance each for the whole list */}
            {editable && (
                <DeleteNoteDialog
                    target={visibleDeleteTarget}
                    onConfirm={handleConfirmDelete}
                    onCancel={handleCancelDelete}
                />
            )}
            <ImagePreviewDialog imageFile={previewImageFile} onClose={handleCloseImage} />
        </div>
    );
};
