'use client';

import { useEffect, useLayoutEffect, useRef, useState, KeyboardEvent } from 'react';

/** Editor state handed to the owner when the editor unmounts without commit/cancel */
export interface InlineEditorDraft {
  value: string;
  selectionStart?: number;
  selectionEnd?: number;
  /** The textarea had focus when it unmounted */
  hadFocus: boolean;
}

/** How a (re)mounted editor should place focus and caret */
export interface InlineEditorRestore {
  focus: boolean;
  selectionStart?: number;
  selectionEnd?: number;
}

export interface InlineTextEditorProps {
  /** Initial value (exactly what the row displayed, or the owner's saved draft) */
  initialValue: string;
  placeholder?: string;
  ariaLabel?: string;
  /** Enter or blur (and unmount, see `onUnmountDraft`) */
  onCommit: (value: string) => void;
  /** Escape */
  onCancel: () => void;
  /** Every change of the text (lets the owner keep the draft across remounts) */
  onDraftChange?: (value: string) => void;
  /**
   * Called instead of committing when the editor unmounts without having committed or
   * cancelled. The owner decides whether this is a remount of a row that is still being
   * edited (keep the draft) or the end of editing (commit). Without it, the editor commits
   * its current value on unmount.
   */
  onUnmountDraft?: (draft: InlineEditorDraft) => void;
  /** Read once on mount: where to put focus/caret. Default: focus with the caret at the end */
  getRestore?: () => InlineEditorRestore | undefined;
}

/**
 * Auto-growing textarea used to edit a transcript row in place.
 * Enter = save, Shift+Enter = newline, Esc = cancel, blur = save.
 * Commit/cancel fire at most once per mount (removal after Enter must not
 * trigger a second commit through blur). Typed text is never lost on unmount:
 * it is committed, or handed to `onUnmountDraft`.
 */
export function InlineTextEditor({
  initialValue,
  placeholder,
  ariaLabel = 'Edit note text',
  onCommit,
  onCancel,
  onDraftChange,
  onUnmountDraft,
  getRestore,
}: InlineTextEditorProps) {
  const [value, setValue] = useState(initialValue);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const doneRef = useRef(false);
  const mountedRef = useRef(false);
  // Latest value/callbacks for the unmount cleanup
  const valueRef = useRef(initialValue);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const onUnmountDraftRef = useRef(onUnmountDraft);
  onUnmountDraftRef.current = onUnmountDraft;
  // IME: composition in progress, or ended in the current tick
  const composingRef = useRef(false);
  const compositionJustEndedRef = useRef(false);

  // Grow with content (row re-measure in the virtualized list is handled by its ResizeObserver)
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  // Unmount without commit/cancel: hand the draft to the owner, or commit it.
  // A layout-effect cleanup runs before React detaches the DOM node, so focus and
  // selection are still readable, and it marks the editor unmounted before any blur
  // a browser may dispatch while removing the focused node (that blur is ignored).
  useLayoutEffect(() => {
    mountedRef.current = true;
    const el = textareaRef.current;
    return () => {
      mountedRef.current = false;
      if (doneRef.current) return;
      const onUnmount = onUnmountDraftRef.current;
      if (onUnmount) {
        let hadFocus = false;
        let selectionStart: number | undefined;
        let selectionEnd: number | undefined;
        try {
          hadFocus = !!el && el.ownerDocument?.activeElement === el;
          selectionStart = el?.selectionStart ?? undefined;
          selectionEnd = el?.selectionEnd ?? undefined;
        } catch {
          // ignore (non-DOM environments)
        }
        onUnmount({ value: valueRef.current, selectionStart, selectionEnd, hadFocus });
        return;
      }
      // Standalone: commit, unless this was only an effect replay (the editor is mounted again)
      queueMicrotask(() => {
        if (mountedRef.current || doneRef.current) return;
        doneRef.current = true;
        onCommitRef.current(valueRef.current);
      });
    };
  }, []);

  // Focus once on mount with the caret at the end (or where the owner's draft had it)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const restore = getRestore?.();
    if (restore && !restore.focus) return;
    el.focus({ preventScroll: true });
    const end = el.value.length;
    const start = Math.min(restore?.selectionStart ?? end, end);
    const stop = Math.min(restore?.selectionEnd ?? start, end);
    try {
      el.setSelectionRange(start, stop);
    } catch {
      // ignore (non-text input environments)
    }
  }, []);

  const commit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCommit(valueRef.current);
  };

  const cancel = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCancel();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Don't interfere with IME composition. WebKit delivers the Enter that confirms a
    // candidate with isComposing === false but keyCode 229, sometimes in the same tick
    // as compositionend.
    if (
      (e.nativeEvent as any)?.isComposing ||
      e.keyCode === 229 ||
      composingRef.current ||
      compositionJustEndedRef.current
    ) {
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }
  };

  return (
    <textarea
      ref={textareaRef}
      value={value}
      rows={1}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onChange={(e) => {
        const next = e.target.value;
        valueRef.current = next;
        setValue(next);
        onDraftChange?.(next);
      }}
      onKeyDown={handleKeyDown}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
        compositionJustEndedRef.current = true;
        setTimeout(() => {
          compositionJustEndedRef.current = false;
        }, 0);
      }}
      onBlur={() => {
        // Ignore the blur some engines dispatch while removing the focused node
        if (mountedRef.current) commit();
      }}
      className="w-full resize-none overflow-hidden rounded-md border border-blue-300 bg-white px-2 py-1 text-base leading-relaxed text-gray-800 shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-200"
    />
  );
}
