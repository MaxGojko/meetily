import { useState, useEffect, useRef } from 'react';
import { TranscriptSegmentData } from '@/types';

const INTERVAL_MS = 15; // Character reveal interval
const DURATION_MS = 800; // Total streaming duration
const INITIAL_CHARS = 5; // Show first N characters immediately

interface StreamingSegment {
  id: string;
  fullText: string;
  visibleText: string;
}

/**
 * Hook to manage the typewriter/streaming effect for new transcripts
 * Gradually reveals characters in a transcript over 800ms
 */
export function useTranscriptStreaming(
  segments: TranscriptSegmentData[],
  isRecording: boolean,
  enableStreaming: boolean
) {
  const [streamingSegment, setStreamingSegment] = useState<StreamingSegment | null>(null);
  const lastSegmentIdRef = useRef<string | null>(null);
  const streamingIntervalRef = useRef<NodeJS.Timeout | null>(null);
  // Ids present in the previous render: a segment that becomes "latest" only because
  // a newer one was deleted must not replay the typewriter effect
  const knownIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!isRecording || !enableStreaming || segments.length === 0) {
      // Clear streaming when not recording
      if (streamingIntervalRef.current) {
        clearInterval(streamingIntervalRef.current);
        streamingIntervalRef.current = null;
      }
      setStreamingSegment(null);
      lastSegmentIdRef.current = null;
      knownIdsRef.current = new Set(segments.map(s => s.id));
      return;
    }

    const latestSegment = segments[segments.length - 1];
    const previouslyKnown = knownIdsRef.current;
    knownIdsRef.current = new Set(segments.map(s => s.id));
    const isNewlyArrived = !previouslyKnown.has(latestSegment.id);
    // Only engine output streams in; user notes/pictures appear at once
    const isEngineSegment = (latestSegment.kind ?? 'transcript') === 'transcript';

    // Check if this is a new segment
    if (latestSegment.id !== lastSegmentIdRef.current && (!isNewlyArrived || !isEngineSegment)) {
      // Latest row changed without new engine text (delete, note added): stop any animation
      lastSegmentIdRef.current = latestSegment.id;
      if (streamingIntervalRef.current) {
        clearInterval(streamingIntervalRef.current);
        streamingIntervalRef.current = null;
      }
      setStreamingSegment(null);
    } else if (latestSegment.id !== lastSegmentIdRef.current) {
      lastSegmentIdRef.current = latestSegment.id;

      // Clear any existing streaming interval
      if (streamingIntervalRef.current) {
        clearInterval(streamingIntervalRef.current);
        streamingIntervalRef.current = null;
      }

      const fullText = latestSegment.text;

      // Show first characters immediately
      const initialText = fullText.substring(0, Math.min(INITIAL_CHARS, fullText.length));

      setStreamingSegment({
        id: latestSegment.id,
        fullText,
        visibleText: initialText,
      });

      // If text is short enough, no need to stream
      if (fullText.length <= INITIAL_CHARS) {
        return;
      }

      // Calculate how many characters to reveal per tick
      const totalTicks = Math.floor(DURATION_MS / INTERVAL_MS);
      const remainingChars = fullText.length - INITIAL_CHARS;
      const charsPerTick = Math.max(2, Math.ceil(remainingChars / totalTicks));

      let charIndex = INITIAL_CHARS;

      streamingIntervalRef.current = setInterval(() => {
        charIndex += charsPerTick;

        if (charIndex >= fullText.length) {
          // Streaming complete - show full text
          setStreamingSegment({
            id: latestSegment.id,
            fullText,
            visibleText: fullText,
          });

          // Clear interval
          if (streamingIntervalRef.current) {
            clearInterval(streamingIntervalRef.current);
            streamingIntervalRef.current = null;
          }
        } else {
          // Update visible text
          setStreamingSegment(prev => prev ? {
            ...prev,
            visibleText: fullText.substring(0, charIndex),
          } : null);
        }
      }, INTERVAL_MS);
    }

    // Cleanup on unmount or when dependencies change
    return () => {
      if (streamingIntervalRef.current) {
        clearInterval(streamingIntervalRef.current);
        streamingIntervalRef.current = null;
      }
    };
  }, [segments, isRecording, enableStreaming]);

  /**
   * Get the display text for a segment, with streaming effect if applicable
   */
  const getDisplayText = (segment: TranscriptSegmentData): string => {
    // Only while the text is unchanged: once the user edits the row, show the edit
    if (streamingSegment && segment.id === streamingSegment.id && segment.text === streamingSegment.fullText) {
      return streamingSegment.visibleText;
    }
    return segment.text;
  };

  // A streaming row whose text was edited is no longer "streaming"
  const isStillStreaming = !!streamingSegment
    && segments.some(s => s.id === streamingSegment.id && s.text === streamingSegment.fullText);

  return {
    streamingSegmentId: isStillStreaming ? streamingSegment!.id : null,
    getDisplayText,
  };
}
